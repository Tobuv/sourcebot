import 'server-only';
import { Job, Worker } from "bullmq";
import { createLogger, env } from "@sourcebot/shared";
import { __unsafePrisma } from "@/prisma";
import { DEEPSEARCH_CANCEL_CHANNEL, DEEPSEARCH_QUEUE_NAME } from "../constants";
import { createRedisConnection } from "../redis.server";
import { publishQuestionState } from "../runtime/events";
import { RUN_HEARTBEAT_INTERVAL_MS, runQuestion } from "../runtime/runQuestion";
import { notifySlackQuestionFinished } from "../slack/events.server";
import { enqueueQuestion, type DeepSearchJobData } from "./queue";
import { startFanoutWorker } from "../fanout/worker.server";

const logger = createLogger('deepsearch-worker');

/** A running question without heartbeat for this long was interrupted (e.g. its process stopped). */
const INTERRUPTED_AFTER_MS = 6 * RUN_HEARTBEAT_INTERVAL_MS;
/** How often an interrupted question is resumed before it fails. */
const MAX_RESUMES = 2;
/** How often this process looks for interrupted questions. */
const RECOVERY_INTERVAL_MS = 60_000;

const runningControllers = new Map<string, AbortController>();

let worker: Worker<DeepSearchJobData> | undefined;

/**
 * Claims a queued question. Returns false if the question is no longer queued
 * (e.g. canceled before it started, or already claimed).
 */
const claimQuestion = async (questionId: string) => {
    const now = new Date();
    const { count } = await __unsafePrisma.deepSearchQuestion.updateMany({
        where: { id: questionId, state: 'QUEUED' },
        // `updatedAt` is the run's heartbeat.
        data: { state: 'PROCESSING', updatedAt: now },
    });
    if (count === 1) {
        // A resumed question keeps the time it first started.
        await __unsafePrisma.deepSearchQuestion.updateMany({
            where: { id: questionId, startedAt: null },
            data: { startedAt: now },
        });
    }
    return count === 1;
};

const processJob = async (job: Job<DeepSearchJobData>) => {
    const { questionId } = job.data;
    if (!await claimQuestion(questionId)) {
        logger.info(`Question ${questionId} is no longer queued; skipping.`);
        return;
    }

    const controller = new AbortController();
    runningControllers.set(questionId, controller);
    try {
        logger.info(`Researching question ${questionId}`);
        await runQuestion(questionId, controller.signal);
    } finally {
        runningControllers.delete(questionId);
        // Questions asked from Slack get their answer posted to the thread.
        await notifySlackQuestionFinished(questionId).catch((error) => logger.error(`Failed to notify Slack about ${questionId}`, error));
    }
};

/**
 * Resumes questions whose run was interrupted (their process stopped, e.g. a
 * restart or a crash): runs record a heartbeat while they work. The step that
 * was cut off is redone. A question interrupted too often fails instead.
 */
const recoverInterruptedQuestions = async () => {
    const staleBefore = new Date(Date.now() - INTERRUPTED_AFTER_MS);
    const stale = await __unsafePrisma.deepSearchQuestion.findMany({
        where: { state: 'PROCESSING', updatedAt: { lt: staleBefore } },
        select: { id: true, resumeCount: true },
    });
    for (const { id, resumeCount } of stale) {
        if (runningControllers.has(id)) {
            // Running in this process (its heartbeat is late, e.g. a long synchronous analysis).
            continue;
        }
        const where = { id, state: 'PROCESSING' as const, updatedAt: { lt: staleBefore } };
        if (resumeCount < MAX_RESUMES) {
            const { count } = await __unsafePrisma.deepSearchQuestion.updateMany({
                where,
                data: { state: 'QUEUED', resumeCount: { increment: 1 } },
            });
            if (count === 1) {
                logger.warn(`Resuming interrupted Deep Search question ${id}.`);
                await enqueueQuestion(id, { resume: true }).catch(async (error) => {
                    logger.error(`Failed to enqueue the interrupted question ${id}`, error);
                    await __unsafePrisma.deepSearchQuestion.updateMany({
                        where: { id, state: 'QUEUED' },
                        data: { state: 'ERROR', errorCode: 'ERROR_INTERNAL', errorMessage: 'The research was interrupted.', finishedAt: new Date() },
                    });
                });
                await publishQuestionState(id).catch(() => undefined);
            }
            continue;
        }
        const { count } = await __unsafePrisma.deepSearchQuestion.updateMany({
            where,
            data: {
                state: 'ERROR',
                errorCode: 'ERROR_INTERNAL',
                errorMessage: 'The research was interrupted too often.',
                finishedAt: new Date(),
            },
        });
        if (count === 1) {
            logger.warn(`Deep Search question ${id} was interrupted ${resumeCount + 1} times; marked as failed.`);
            await publishQuestionState(id).catch(() => undefined);
            await notifySlackQuestionFinished(id).catch(() => undefined);
        }
    }
};

/**
 * Starts the Deep Search worker in this process. Idempotent.
 */
export const startDeepSearchWorker = async () => {
    if (worker) {
        return;
    }

    worker = new Worker<DeepSearchJobData>(DEEPSEARCH_QUEUE_NAME, processJob, {
        connection: createRedisConnection(),
        concurrency: env.DEEPSEARCH_WORKER_CONCURRENCY,
        // Agent runs are long; give the worker plenty of time before a job is considered stalled.
        lockDuration: 5 * 60 * 1000,
        stalledInterval: 5 * 60 * 1000,
        maxStalledCount: 0,
    });
    worker.on('failed', (job, error) => {
        logger.error(`Deep Search job ${job?.id} failed`, error);
    });

    const subscriber = createRedisConnection();
    await subscriber.subscribe(DEEPSEARCH_CANCEL_CHANNEL);
    subscriber.on('message', (_channel, questionId: string) => {
        runningControllers.get(questionId)?.abort(new Error('Canceled'));
    });

    const recover = () => recoverInterruptedQuestions().catch((error) => logger.error('Failed to recover interrupted Deep Search questions', error));
    await recover();
    setInterval(recover, RECOVERY_INTERVAL_MS).unref();

    logger.info(`Deep Search worker started (concurrency ${env.DEEPSEARCH_WORKER_CONCURRENCY}).`);

    // The sub-agents of fan_out batches (deep mode) run in their own queue.
    await startFanoutWorker();
};
