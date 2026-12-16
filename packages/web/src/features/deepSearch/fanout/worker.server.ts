import 'server-only';
import { Job, Worker } from "bullmq";
import { createLogger, env } from "@sourcebot/shared";
import { __unsafePrisma } from "@/prisma";
import { runAsUser } from "@/middleware/withAuth";
import { DEEPSEARCH_FANOUT_CANCEL_CHANNEL, DEEPSEARCH_FANOUT_QUEUE_NAME } from "../constants";
import { createRedisConnection } from "../redis.server";
import { describeModelError } from "../runtime/errors";
import { resolveRunModels } from "../runtime/models";
import {
    advanceBatch,
    FANOUT_APPROVAL_TIMEOUT_MS,
    FANOUT_ITEM_MAX_ATTEMPTS,
    finishBatch,
    finishItem,
    recordItemUsage,
    retryItem,
} from "./batch.server";
import { FANOUT_ITEM_TIMEOUT_MS, runFanoutItem } from "./itemAgent.server";
import { enqueueFanoutItems, type FanoutJobData } from "./queue.server";
import { getBatchSpec } from "./summary.server";

const logger = createLogger('deepsearch-fanout-worker');

/** How often this process checks batches for time limits, expired approvals and lost items. */
const RECONCILE_INTERVAL_MS = 60_000;
/** An item running longer than this lost its process (e.g. a restart). */
const STALE_ITEM_MS = FANOUT_ITEM_TIMEOUT_MS + 2 * 60 * 1000;
/** A batch without progress for this long has its pending items queued again, in case their jobs were lost. */
const IDLE_BATCH_MS = 10 * 60 * 1000;

/** Items running in this process, to stop them with their batch. */
const runningItems = new Map<string, { batchId: string, controller: AbortController }>();

let worker: Worker<FanoutJobData> | undefined;

/** Runs one item of a batch as the user who asked the question. */
const processItem = async (job: Job<FanoutJobData>) => {
    const { itemId } = job.data;
    const item = await __unsafePrisma.deepSearchFanoutItem.findUnique({
        where: { id: itemId },
        include: { batch: { include: { question: { include: { conversation: true } } } } },
    });
    if (!item || item.state !== 'PENDING' || item.batch.finishedAt || !['PILOT', 'RUNNING'].includes(item.batch.state)) {
        return;
    }
    const { count } = await __unsafePrisma.deepSearchFanoutItem.updateMany({
        where: { id: itemId, state: 'PENDING' },
        data: { state: 'RUNNING', attempts: { increment: 1 }, startedAt: new Date() },
    });
    if (count === 0) {
        // Claimed by another worker.
        return;
    }

    const attempt = item.attempts + 1;
    const { batch } = item;
    const { question } = batch;
    const ref = { id: item.id, batchId: batch.id };
    const userId = question.askedById ?? question.conversation.createdById;
    if (!userId) {
        await finishItem(ref, { state: 'FAILED', error: 'The question has no owner.' });
        return;
    }

    const controller = new AbortController();
    runningItems.set(itemId, { batchId: batch.id, controller });
    try {
        await runAsUser({ userId }, async () => {
            const models = await resolveRunModels(question.conversation.languageModelKey);
            if (!models) {
                await finishItem(ref, { state: 'FAILED', error: 'No language model is configured.' });
                return;
            }
            const spec = getBatchSpec(batch);
            const run = await runFanoutItem({
                spec,
                item: { key: item.key, ...(item.repo ? { repo: item.repo } : {}), input: item.input as Record<string, unknown> },
                model: models.fast,
                identity: {
                    questionId: question.id,
                    conversationId: question.conversationId,
                    userId,
                    orgId: question.conversation.orgId,
                },
                abortSignal: controller.signal,
            });
            await recordItemUsage(ref, run);
            if (controller.signal.aborted) {
                // Stopped with its batch, which already skipped it.
                return;
            }

            const pricing = models.fast.config.pricing;
            if (run.report) {
                await finishItem(ref, { state: 'DONE', report: run.report }, { pricing });
            } else if (run.error === undefined) {
                await finishItem(ref, { state: 'FAILED', error: `The sub-agent did not report a result within ${spec.maxStepsPerItem} steps.` }, { pricing });
            } else if (run.timedOut) {
                await finishItem(ref, { state: 'FAILED', error: `The item took longer than ${FANOUT_ITEM_TIMEOUT_MS / 60_000} minutes.` }, { pricing });
            } else if (attempt < FANOUT_ITEM_MAX_ATTEMPTS) {
                logger.warn(`Fan-out item ${itemId} failed (attempt ${attempt}); retrying.`, run.error);
                await retryItem(ref, describeModelError(run.error), attempt);
            } else {
                await finishItem(ref, { state: 'FAILED', error: describeModelError(run.error) }, { pricing });
            }
        });
    } catch (error) {
        logger.error(`Fan-out item ${itemId} failed`, error);
        await finishItem(ref, { state: 'FAILED', error: describeModelError(error) })
            .catch((finishError) => logger.error(`Failed to record the failure of fan-out item ${itemId}`, finishError));
    } finally {
        runningItems.delete(itemId);
    }
};

/**
 * Keeps batches moving when something went wrong elsewhere: ends batches at
 * their time limit and approvals nobody gave in time, and runs again items
 * whose process stopped and items whose queued jobs were lost.
 */
export const reconcileFanoutBatches = async (now = Date.now()) => {
    const overdue = await __unsafePrisma.deepSearchFanoutBatch.findMany({
        where: { finishedAt: null, state: { in: ['PILOT', 'RUNNING'] }, startedAt: { lt: new Date(now - env.DEEPSEARCH_FANOUT_MAX_DURATION_MS) } },
        select: { id: true },
    });
    for (const batch of overdue) {
        logger.warn(`Fan-out batch ${batch.id} reached its time limit.`);
        await finishBatch(batch.id, 'COMPLETED', { from: ['PILOT', 'RUNNING'], timedOut: true });
    }

    const expired = await __unsafePrisma.deepSearchFanoutBatch.findMany({
        where: { finishedAt: null, state: 'AWAITING_APPROVAL', updatedAt: { lt: new Date(now - FANOUT_APPROVAL_TIMEOUT_MS) } },
        select: { id: true },
    });
    for (const batch of expired) {
        logger.info(`Fan-out batch ${batch.id} was not approved in time.`);
        await finishBatch(batch.id, 'DECLINED', { from: ['AWAITING_APPROVAL'], decision: { action: 'expired', at: new Date(now).toISOString() } });
    }

    const stale = await __unsafePrisma.deepSearchFanoutItem.findMany({
        where: { state: 'RUNNING', startedAt: { lt: new Date(now - STALE_ITEM_MS) }, batch: { finishedAt: null } },
        select: { id: true, batchId: true, attempts: true },
    });
    for (const item of stale.filter((item) => !runningItems.has(item.id))) {
        if (item.attempts >= FANOUT_ITEM_MAX_ATTEMPTS) {
            await finishItem(item, { state: 'FAILED', error: 'The item was interrupted too often.' });
            continue;
        }
        const { count } = await __unsafePrisma.deepSearchFanoutItem.updateMany({
            where: { id: item.id, state: 'RUNNING' },
            data: { state: 'PENDING' },
        });
        if (count > 0) {
            logger.warn(`Fan-out item ${item.id} was interrupted; running it again.`);
            await enqueueFanoutItems([item.id], { retry: true });
        }
    }

    const idle = await __unsafePrisma.deepSearchFanoutBatch.findMany({
        where: { finishedAt: null, state: { in: ['PILOT', 'RUNNING'] }, updatedAt: { lt: new Date(now - IDLE_BATCH_MS) } },
    });
    for (const batch of idle) {
        const spec = getBatchSpec(batch);
        const pilot = batch.state === 'PILOT';
        const pending = await __unsafePrisma.deepSearchFanoutItem.findMany({
            where: { batchId: batch.id, state: 'PENDING', ...(pilot ? { index: { in: spec.pilotIndices } } : {}) },
            select: { id: true },
            orderBy: { index: 'asc' },
        });
        // Not checked again before another idle period.
        await __unsafePrisma.deepSearchFanoutBatch.update({ where: { id: batch.id }, data: { updatedAt: new Date() } });
        if (pending.length > 0) {
            logger.warn(`Fan-out batch ${batch.id} made no progress; queuing its ${pending.length} pending items again.`);
            await enqueueFanoutItems(pending.map((item) => item.id), { retry: true, pilot });
        } else {
            await advanceBatch(batch.id);
        }
    }
};

/**
 * Starts the worker that runs fan_out items in this process. Idempotent.
 */
export const startFanoutWorker = async () => {
    if (worker) {
        return;
    }

    worker = new Worker<FanoutJobData>(DEEPSEARCH_FANOUT_QUEUE_NAME, processItem, {
        connection: createRedisConnection(),
        concurrency: env.DEEPSEARCH_FANOUT_CONCURRENCY,
    });
    worker.on('failed', (job, error) => {
        logger.error(`Fan-out job ${job?.id} failed`, error);
    });

    const subscriber = createRedisConnection();
    await subscriber.subscribe(DEEPSEARCH_FANOUT_CANCEL_CHANNEL);
    subscriber.on('message', (_channel, batchId: string) => {
        for (const running of runningItems.values()) {
            if (running.batchId === batchId) {
                running.controller.abort(new Error('Canceled'));
            }
        }
    });

    const reconcile = () => reconcileFanoutBatches().catch((error) => logger.error('Failed to reconcile fan-out batches', error));
    await reconcile();
    setInterval(reconcile, RECONCILE_INTERVAL_MS).unref();

    logger.info(`Fan-out worker started (concurrency ${env.DEEPSEARCH_FANOUT_CONCURRENCY}).`);
};
