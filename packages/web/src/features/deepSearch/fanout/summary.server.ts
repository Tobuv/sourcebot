import 'server-only';
import type { DeepSearchFanoutBatch, DeepSearchFanoutItem } from "@sourcebot/db";
import { __unsafePrisma } from "@/prisma";
import { addUsageByModel, type UsageByModel } from "../cost";
import type { FanoutBatchSpec, ResultRow } from "./items";
import { ACTIVE_FANOUT_BATCH_STATES, type FanoutBatchSummary, type FanoutItemReport, type FanoutItemView } from "./types";

export const getBatchSpec = (batch: Pick<DeepSearchFanoutBatch, 'spec'>) => batch.spec as unknown as FanoutBatchSpec;

export const toResultRow = (item: DeepSearchFanoutItem): ResultRow => ({
    index: item.index,
    key: item.key,
    ...(item.repo ? { repo: item.repo } : {}),
    input: item.input as Record<string, unknown>,
    state: item.state,
    ...(item.result ? { report: item.result as unknown as FanoutItemReport } : {}),
    ...(item.error ? { error: item.error } : {}),
});

const toItemView = (item: DeepSearchFanoutItem): FanoutItemView => {
    const { input: _input, ...row } = toResultRow(item);
    return row;
};

/** The progress of the question's active batches, for its snapshots. */
export const getActiveBatchSummaries = async (questionId: string): Promise<FanoutBatchSummary[]> => {
    const batches = await __unsafePrisma.deepSearchFanoutBatch.findMany({
        where: { questionId, state: { in: [...ACTIVE_FANOUT_BATCH_STATES] } },
        orderBy: { createdAt: 'asc' },
    });
    return Promise.all(batches.map(async (batch) => {
        const spec = getBatchSpec(batch);
        const pilot = batch.state === 'AWAITING_APPROVAL'
            ? await __unsafePrisma.deepSearchFanoutItem.findMany({
                where: { batchId: batch.id, index: { in: spec.pilotIndices } },
                orderBy: { index: 'asc' },
            })
            : undefined;
        return {
            id: batch.id,
            toolCallId: batch.toolCallId,
            description: batch.description,
            task: spec.task,
            outputFields: spec.outputFields.map(({ name, description }) => ({ name, description })),
            tools: spec.tools,
            state: batch.state,
            totalItems: batch.totalItems,
            finishedItems: batch.finishedItems,
            failedItems: batch.failedItems,
            pilotItems: batch.pilotItems,
            inputTokens: batch.inputTokens,
            outputTokens: batch.outputTokens,
            ...(batch.startedAt ? { startedAt: batch.startedAt.toISOString() } : {}),
            ...(pilot ? {
                pilot: {
                    items: pilot.map(toItemView),
                    ...(spec.estimate ? { estimate: spec.estimate } : {}),
                    ...(spec.previousItems !== undefined ? { previousItems: spec.previousItems } : {}),
                },
            } : {}),
        };
    }));
};

/**
 * The tokens used by the question's batches, by model. Shown with the
 * question's own usage; they count towards the quota separately (see the
 * batch's usage event), not towards the question's token budget.
 */
export const getFanoutUsage = async (questionId: string): Promise<UsageByModel> => {
    const batches = await __unsafePrisma.deepSearchFanoutBatch.findMany({
        where: { questionId },
        select: { spec: true, inputTokens: true, cachedInputTokens: true, outputTokens: true },
    });
    const usage: UsageByModel = {};
    for (const batch of batches) {
        addUsageByModel(usage, {
            [getBatchSpec(batch).modelKey]: {
                inputTokens: batch.inputTokens,
                cachedInputTokens: batch.cachedInputTokens,
                outputTokens: batch.outputTokens,
            },
        });
    }
    return usage;
};
