import 'server-only';
import { Prisma, type DeepSearchFanoutBatch, type DeepSearchFanoutItem } from "@sourcebot/db";
import { createLogger, env } from "@sourcebot/shared";
import { __unsafePrisma } from "@/prisma";
import { saveArtifact } from "../artifacts/artifacts.server";
import type { ModelPricing } from "../cost";
import { getDeepSearchSettings } from "../settings";
import { publishQuestionState } from "../runtime/events";
import { resumeQuestion, setPausedState } from "../runtime/pause";
import {
    estimateRemaining,
    getResultStats,
    toResultsCsv,
    toResultsJson,
    type FanoutBatchSpec,
    type NormalizedItem,
    type PilotItemUsage,
} from "./items";
import { enqueueFanoutItems, publishFanoutCancel } from "./queue.server";
import { getBatchSpec, toResultRow } from "./summary.server";
import { ACTIVE_FANOUT_BATCH_STATES, type FanoutBatchState, type FanoutDecision, type FanoutItemReport } from "./types";

/**
 * The life of a fan_out batch, stored in DeepSearchFanoutBatch / Item:
 *
 *   PILOT ──(pilot items done)──▶ AWAITING_APPROVAL ──continue──▶ RUNNING ──(all done)──▶ COMPLETED
 *                                         └──adjust / skip / expired──▶ DECLINED
 *
 *   - Batches that keep the question under the review threshold start RUNNING.
 *   - Batches over it with no more items than a pilot start AWAITING_APPROVAL
 *     (`spec.approveFirst`): none of their items runs before the decision.
 *   - Any active batch can be CANCELED with its question.
 *
 * The question waits (WAITING / AWAITING_APPROVAL) while its batch is active
 * and is resumed when the batch ends. A batch ends once: `finishedAt` is
 * claimed first, then the results are exported and the state is set.
 */

const logger = createLogger('deepsearch-fanout');

/** A batch nobody approved within this time is not run. */
export const FANOUT_APPROVAL_TIMEOUT_MS = 24 * 60 * 60 * 1000;
/** How often an item runs before it fails. */
export const FANOUT_ITEM_MAX_ATTEMPTS = 3;
const UNFINISHED_ITEM_STATES = ['PENDING', 'RUNNING'] as const;
const PROGRESS_PUBLISH_DELAY_MS = 1000;

const toJson = (value: unknown) => value as Prisma.InputJsonValue;

const pendingPublishes = new Map<string, NodeJS.Timeout>();

/** Publishes the progress of a question's batches to its subscribers (at most about once a second). */
export const publishFanoutProgress = (questionId: string) => {
    if (pendingPublishes.has(questionId)) {
        return;
    }
    pendingPublishes.set(questionId, setTimeout(() => {
        pendingPublishes.delete(questionId);
        publishQuestionState(questionId).catch((error) => logger.warn(`Failed to publish the progress of ${questionId}`, error));
    }, PROGRESS_PUBLISH_DELAY_MS));
};

export const findBatch = (questionId: string, toolCallId: string) =>
    __unsafePrisma.deepSearchFanoutBatch.findUnique({ where: { questionId_toolCallId: { questionId, toolCallId } } });

export const hasActiveBatch = async (questionId: string) =>
    (await __unsafePrisma.deepSearchFanoutBatch.count({
        where: { questionId, finishedAt: null, state: { in: [...ACTIVE_FANOUT_BATCH_STATES] } },
    })) > 0;

export const countBatches = (questionId: string) =>
    __unsafePrisma.deepSearchFanoutBatch.count({ where: { questionId } });

/**
 * Creates a batch and queues its first items: the pilot items when it needs
 * approval, otherwise all of them.
 */
export const createFanoutBatch = async ({
    questionId,
    toolCallId,
    description,
    spec,
    items,
    pricing,
}: {
    questionId: string;
    toolCallId: string;
    description: string;
    spec: FanoutBatchSpec;
    items: NormalizedItem[];
    /** The price of the sub-agents' model, for the estimate of batches that wait for approval first. */
    pricing?: ModelPricing;
}) => {
    const needsApproval = spec.pilotIndices.length > 0;
    const stored: FanoutBatchSpec = spec.approveFirst
        ? { ...spec, estimate: await estimateBatch(questionId, await getRecentItemUsage(questionId), items.length, pricing) }
        : spec;
    const batch = await __unsafePrisma.deepSearchFanoutBatch.create({
        data: {
            questionId,
            toolCallId,
            description,
            spec: toJson(stored),
            state: spec.approveFirst ? 'AWAITING_APPROVAL' : needsApproval ? 'PILOT' : 'RUNNING',
            totalItems: items.length,
            pilotItems: spec.pilotIndices.length,
            // Set when the items start to run.
            startedAt: spec.approveFirst ? null : new Date(),
            items: {
                createMany: {
                    data: items.map((item, index) => ({
                        index,
                        key: item.key,
                        repo: item.repo ?? null,
                        input: toJson(item.input),
                    })),
                },
            },
        },
    });
    if (spec.approveFirst) {
        logger.info(`Fan-out batch ${batch.id} of question ${questionId}: ${items.length} items, awaiting approval before it runs.`);
        await notifyApprovalNeeded(batch.id);
        return batch;
    }
    const toRun = await __unsafePrisma.deepSearchFanoutItem.findMany({
        where: { batchId: batch.id, ...(needsApproval ? { index: { in: spec.pilotIndices } } : {}) },
        select: { id: true },
        orderBy: { index: 'asc' },
    });
    // If queuing fails, the batch is picked up by `reconcileFanoutBatches`.
    await enqueueFanoutItems(toRun.map((item) => item.id), { pilot: needsApproval })
        .catch((error) => logger.error(`Failed to queue the items of fan-out batch ${batch.id}`, error));
    logger.info(`Fan-out batch ${batch.id} of question ${questionId}: ${items.length} items${needsApproval ? `, pilot of ${spec.pilotIndices.length}` : ''}.`);
    return batch;
};

export type ItemUsage = {
    steps: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
};

/** Adds the usage of a run of an item (finished, failed or stopped) to the item and its batch. */
export const recordItemUsage = async (item: { id: string, batchId: string }, usage: ItemUsage) => {
    if (usage.steps === 0 && usage.inputTokens + usage.outputTokens === 0) {
        return;
    }
    const tokens = {
        inputTokens: { increment: usage.inputTokens },
        cachedInputTokens: { increment: usage.cachedInputTokens },
        outputTokens: { increment: usage.outputTokens },
    };
    await __unsafePrisma.$transaction([
        __unsafePrisma.deepSearchFanoutItem.update({
            where: { id: item.id },
            data: { stepCount: { increment: usage.steps }, ...tokens },
        }),
        __unsafePrisma.deepSearchFanoutBatch.update({ where: { id: item.batchId }, data: tokens }),
    ]);
};

/**
 * Records the result of a running item and moves its batch on. Returns false
 * when the item was no longer running (e.g. its batch was stopped).
 */
export const finishItem = async (
    item: { id: string, batchId: string },
    outcome: { state: 'DONE' | 'FAILED', report?: FanoutItemReport, error?: string },
    { pricing }: { pricing?: ModelPricing } = {},
) => {
    const { count } = await __unsafePrisma.deepSearchFanoutItem.updateMany({
        where: { id: item.id, state: 'RUNNING' },
        data: {
            state: outcome.state,
            result: outcome.report ? toJson(outcome.report) : Prisma.DbNull,
            error: outcome.error ?? null,
            finishedAt: new Date(),
        },
    });
    if (count === 0) {
        return false;
    }
    await __unsafePrisma.deepSearchFanoutBatch.update({
        where: { id: item.batchId },
        data: {
            finishedItems: { increment: 1 },
            ...(outcome.state === 'FAILED' ? { failedItems: { increment: 1 } } : {}),
        },
    });
    await advanceBatch(item.batchId, { pricing });
    return true;
};

/** Queues a running item again after a failed attempt. */
export const retryItem = async (item: { id: string }, error: string, attempt: number) => {
    const { count } = await __unsafePrisma.deepSearchFanoutItem.updateMany({
        where: { id: item.id, state: 'RUNNING' },
        data: { state: 'PENDING', error },
    });
    if (count > 0) {
        await enqueueFanoutItems([item.id], { retry: true, delayMs: 10_000 * attempt });
    }
};

/** Moves a batch on once its pilot or all of its items have finished. */
export const advanceBatch = async (batchId: string, { pricing }: { pricing?: ModelPricing } = {}) => {
    const batch = await __unsafePrisma.deepSearchFanoutBatch.findUnique({ where: { id: batchId } });
    if (!batch) {
        return;
    }
    if (!batch.finishedAt) {
        const spec = getBatchSpec(batch);
        if (batch.state === 'PILOT') {
            const unfinished = await __unsafePrisma.deepSearchFanoutItem.count({
                where: { batchId, index: { in: spec.pilotIndices }, state: { in: [...UNFINISHED_ITEM_STATES] } },
            });
            if (unfinished === 0) {
                await completePilot(batch, pricing);
            }
        } else if (batch.state === 'RUNNING') {
            const unfinished = await __unsafePrisma.deepSearchFanoutItem.count({
                where: { batchId, state: { in: [...UNFINISHED_ITEM_STATES] } },
            });
            if (unfinished === 0) {
                await finishBatch(batchId, 'COMPLETED', { from: ['RUNNING'] });
            }
        }
    }
    publishFanoutProgress(batch.questionId);
};

/** The pilot finished: estimate the rest and wait for the user's decision. */
const toItemUsage = (item: Pick<DeepSearchFanoutItem, 'inputTokens' | 'cachedInputTokens' | 'outputTokens' | 'startedAt' | 'finishedAt'>): PilotItemUsage => ({
    inputTokens: item.inputTokens,
    cachedInputTokens: item.cachedInputTokens,
    outputTokens: item.outputTokens,
    durationMs: item.startedAt && item.finishedAt ? item.finishedAt.getTime() - item.startedAt.getTime() : 0,
});

/** The usage of the items the question's batches ran last, to estimate a batch without a pilot. */
const getRecentItemUsage = async (questionId: string) => {
    const items = await __unsafePrisma.deepSearchFanoutItem.findMany({
        where: { batch: { questionId }, state: { in: ['DONE', 'FAILED'] } },
        orderBy: { finishedAt: 'desc' },
        take: 20,
        select: { inputTokens: true, cachedInputTokens: true, outputTokens: true, startedAt: true, finishedAt: true },
    });
    return items.map(toItemUsage);
};

/** Estimates what running `remainingItems` items of a question's batch takes, from the usage of other items. */
const estimateBatch = async (questionId: string, usage: PilotItemUsage[], remainingItems: number, pricing?: ModelPricing) => {
    const question = await __unsafePrisma.deepSearchQuestion.findUnique({
        where: { id: questionId },
        select: { conversation: { select: { org: true } } },
    });
    return estimateRemaining({
        pilot: usage,
        remainingItems,
        concurrency: env.DEEPSEARCH_FANOUT_CONCURRENCY,
        pricing,
        quotaWeight: question ? getDeepSearchSettings(question.conversation.org).fanoutItemUsageWeight : 0,
    });
};

/**
 * How much fan-out work of a question ran without the user's review. Batches
 * that would take the question past the review threshold are reviewed, so
 * that splitting a list into small batches does not skip the review.
 */
export const getReviewStats = async (questionId: string) => {
    const batches = await __unsafePrisma.deepSearchFanoutBatch.findMany({
        where: { questionId },
        select: { totalItems: true, finishedItems: true, pilotItems: true, decision: true },
    });
    return {
        /** Items of batches that ran without a pilot or a decision. */
        unreviewedItems: batches
            .filter((batch) => batch.pilotItems === 0 && batch.decision === null)
            .reduce((sum, batch) => sum + batch.totalItems, 0),
        /** Items that ran (done or failed) in the question's batches. */
        finishedItems: batches.reduce((sum, batch) => sum + batch.finishedItems, 0),
    };
};

/** Asks the owner for approval in Slack, if the question was asked there. */
const notifyApprovalNeeded = async (batchId: string) => {
    // Imported here: the Slack module depends on the service, which depends on this module.
    await import("../slack/events.server")
        .then(({ notifySlackApprovalNeeded }) => notifySlackApprovalNeeded(batchId))
        .catch((error) => logger.error(`Failed to notify Slack about fan-out batch ${batchId}`, error));
};

const completePilot = async (batch: DeepSearchFanoutBatch, pricing?: ModelPricing) => {
    const spec = getBatchSpec(batch);
    const pilot = await __unsafePrisma.deepSearchFanoutItem.findMany({
        where: { batchId: batch.id, index: { in: spec.pilotIndices }, state: { in: ['DONE', 'FAILED'] } },
    });
    const estimate = await estimateBatch(batch.questionId, pilot.map(toItemUsage), batch.totalItems - spec.pilotIndices.length, pricing);
    const { count } = await __unsafePrisma.deepSearchFanoutBatch.updateMany({
        where: { id: batch.id, state: 'PILOT', finishedAt: null },
        data: { state: 'AWAITING_APPROVAL', spec: toJson({ ...spec, estimate }) },
    });
    if (count > 0) {
        logger.info(`Fan-out batch ${batch.id}: pilot finished; awaiting approval.`);
        // If the question is not paused yet, it notices the state when it pauses.
        await setPausedState(batch.questionId, 'AWAITING_APPROVAL');
        await notifyApprovalNeeded(batch.id);
    }
};

/**
 * Ends a batch that is in one of the `from` states: items that did not run
 * are skipped (running ones are stopped), the results are exported, the
 * usage is recorded and the question continues (unless the batch was
 * canceled with it). Returns false if the batch already ended.
 */
export const finishBatch = async (
    batchId: string,
    state: 'COMPLETED' | 'DECLINED' | 'CANCELED',
    { from, decision, timedOut = false }: { from: readonly FanoutBatchState[], decision?: FanoutDecision, timedOut?: boolean },
) => {
    const now = new Date();
    const { count } = await __unsafePrisma.deepSearchFanoutBatch.updateMany({
        where: { id: batchId, finishedAt: null, state: { in: [...from] } },
        data: { finishedAt: now, ...(decision ? { decision: toJson(decision) } : {}) },
    });
    if (count === 0) {
        return false;
    }

    await __unsafePrisma.deepSearchFanoutItem.updateMany({
        where: { batchId, state: { in: [...UNFINISHED_ITEM_STATES] } },
        data: { state: 'SKIPPED', finishedAt: now },
    });
    await publishFanoutCancel(batchId).catch((error) => logger.warn(`Failed to stop the items of fan-out batch ${batchId}`, error));

    const batch = await __unsafePrisma.deepSearchFanoutBatch.findUniqueOrThrow({
        where: { id: batchId },
        include: {
            items: { orderBy: { index: 'asc' } },
            question: {
                select: {
                    source: true,
                    askedById: true,
                    conversation: { select: { orgId: true, createdById: true, org: true } },
                },
            },
        },
    });
    const spec = getBatchSpec(batch);
    const rows = batch.items.map(toResultRow);
    const stats = getResultStats(rows);
    const ran = stats.done + stats.failed;

    const artifactIds: string[] = [];
    if (state !== 'CANCELED' && ran > 0) {
        const files: [string, string][] = [
            [`fanout-${spec.number}.csv`, toResultsCsv(spec.outputFields, rows)],
            [`fanout-${spec.number}.json`, toResultsJson(rows)],
        ];
        for (const [name, content] of files) {
            try {
                artifactIds.push((await saveArtifact({ questionId: batch.questionId, name, content })).id);
            } catch (error) {
                logger.error(`Failed to export ${name} of fan-out batch ${batchId}`, error);
            }
        }
    }

    await __unsafePrisma.deepSearchFanoutBatch.update({
        where: { id: batchId },
        data: {
            state,
            artifactIds,
            usageByModel: toJson({
                [spec.modelKey]: {
                    inputTokens: batch.inputTokens,
                    cachedInputTokens: batch.cachedInputTokens,
                    outputTokens: batch.outputTokens,
                },
            }),
            ...(timedOut ? { spec: toJson({ ...spec, timedOut: true }) } : {}),
        },
    });

    // The items that ran count towards the quota of the user who asked.
    const { question } = batch;
    const userId = question.askedById ?? question.conversation.createdById;
    if (userId && (ran > 0 || batch.inputTokens + batch.outputTokens > 0)) {
        await __unsafePrisma.deepSearchUsageEvent.create({
            data: {
                orgId: question.conversation.orgId,
                userId,
                kind: 'fanout',
                source: question.source,
                // Rounded: 12 × 0.05 is 0.6000000000000001 in floating point.
                weight: Math.round(ran * getDeepSearchSettings(question.conversation.org).fanoutItemUsageWeight * 1000) / 1000,
                inputTokens: batch.inputTokens,
                cachedInputTokens: batch.cachedInputTokens,
                outputTokens: batch.outputTokens,
                modelKey: spec.modelKey,
            },
        }).catch((error) => logger.error(`Failed to record the usage of fan-out batch ${batchId}`, error));
    }

    logger.info(`Fan-out batch ${batchId} ${state.toLowerCase()}: ${stats.done} done, ${stats.failed} failed, ${stats.skipped} not run.`);
    if (state !== 'CANCELED') {
        // If the question is not paused yet, it notices the end of the batch when it pauses.
        await resumeQuestion(batch.questionId);
    }
    publishFanoutProgress(batch.questionId);
    return true;
};

/** Stops the active batches of a question (when it is canceled or fails). */
export const cancelFanoutBatches = async (questionId: string) => {
    const batches = await __unsafePrisma.deepSearchFanoutBatch.findMany({
        where: { questionId, finishedAt: null, state: { in: [...ACTIVE_FANOUT_BATCH_STATES] } },
        select: { id: true },
    });
    for (const batch of batches) {
        await finishBatch(batch.id, 'CANCELED', { from: ACTIVE_FANOUT_BATCH_STATES });
    }
};

/**
 * Applies the user's decision on a batch awaiting approval: run the rest, or
 * not (the agent continues with the pilot results and the user's comment).
 * Returns false if the batch no longer awaits approval.
 */
export const decideFanoutBatch = async (batch: Pick<DeepSearchFanoutBatch, 'id' | 'questionId'>, decision: FanoutDecision) => {
    if (decision.action !== 'continue') {
        return finishBatch(batch.id, 'DECLINED', { from: ['AWAITING_APPROVAL'], decision });
    }
    const { count } = await __unsafePrisma.deepSearchFanoutBatch.updateMany({
        where: { id: batch.id, state: 'AWAITING_APPROVAL', finishedAt: null },
        // The time limit counts from now: waiting for approval does not count.
        data: { state: 'RUNNING', decision: toJson(decision), startedAt: new Date() },
    });
    if (count === 0) {
        return false;
    }
    await setPausedState(batch.questionId, 'WAITING');
    const pending = await __unsafePrisma.deepSearchFanoutItem.findMany({
        where: { batchId: batch.id, state: 'PENDING' },
        select: { id: true },
        orderBy: { index: 'asc' },
    });
    if (pending.length === 0) {
        await finishBatch(batch.id, 'COMPLETED', { from: ['RUNNING'] });
    } else {
        await enqueueFanoutItems(pending.map((item) => item.id))
            .catch((error) => logger.error(`Failed to queue the items of fan-out batch ${batch.id}`, error));
    }
    publishFanoutProgress(batch.questionId);
    return true;
};
