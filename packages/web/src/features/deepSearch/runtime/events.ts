import 'server-only';
import { createLogger } from "@sourcebot/shared";
import { __unsafePrisma } from "@/prisma";
import { DeepSearchQuestion, Prisma } from "@sourcebot/db";
import {
    isActiveState,
    questionSnapshotKey,
    questionUpdatesChannel,
    SNAPSHOT_PERSIST_INTERVAL_MS,
    SNAPSHOT_PUBLISH_INTERVAL_MS,
    SNAPSHOT_TTL_SECONDS,
} from "../constants";
import { getRedis } from "../redis.server";
import type { DeepSearchErrorCode, LedgerEntry, QuestionSnapshot } from "../types";
import { getActiveBatchSummaries } from "../fanout/summary.server";

const logger = createLogger('deepsearch-events');

/** Usage of a running question, persisted with its progress so that a resumed run continues from it. */
export type RunProgress = {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    usageByModel: Prisma.InputJsonValue;
    activeDurationMs: number;
};

/** The usage of a run, in the form persisted with its progress. */
export const getRunProgress = (budget: {
    usage: { inputTokens: number, cachedInputTokens: number, outputTokens: number, durationMs: number },
    usageByModel: object,
}): RunProgress => ({
    inputTokens: budget.usage.inputTokens,
    cachedInputTokens: budget.usage.cachedInputTokens,
    outputTokens: budget.usage.outputTokens,
    usageByModel: budget.usageByModel as Prisma.InputJsonValue,
    activeDurationMs: Math.round(budget.usage.durationMs),
});

/**
 * The version of the next snapshot of a question. Versions increase across
 * runs of the same question (a paused question is resumed by a new run, maybe
 * in another process), so they are based on the clock and on the last
 * published version.
 */
export const nextSnapshotVersion = (previous: number, now = Date.now()) => Math.max(now, previous + 1);

/**
 * Publishes the progress of a running question:
 * - the latest snapshot is stored in Redis and subscribers are notified (throttled);
 * - the running state is written to the database less often, so that progress
 *   survives a Redis restart, can be shown by polling clients and a run
 *   interrupted by a restart can be resumed. Each write also serves as the
 *   run's heartbeat (`updatedAt`).
 */
export class SnapshotPublisher {
    private version: number;
    private latest: QuestionSnapshot | undefined;
    private lastPublishedAt = 0;
    private lastPersistedAt = 0;
    private publishTimer: NodeJS.Timeout | undefined;
    private persistTimer: NodeJS.Timeout | undefined;
    private pending: Promise<unknown> = Promise.resolve();
    private readonly getProgress: (() => RunProgress) | undefined;
    private persistedVersion: number | undefined;

    constructor(
        private readonly questionId: string,
        { initialVersion = 0, getProgress }: {
            /** The version of the last snapshot published for the question (by an earlier run). */
            initialVersion?: number;
            /** Usage persisted with the progress. */
            getProgress?: () => RunProgress;
        } = {},
    ) {
        this.version = initialVersion;
        this.getProgress = getProgress;
    }

    update(snapshot: Omit<QuestionSnapshot, 'version' | 'questionId'>, { force = false } = {}) {
        this.version = nextSnapshotVersion(this.version);
        this.latest = { ...snapshot, questionId: this.questionId, version: this.version };

        const now = Date.now();
        if (force || now - this.lastPublishedAt >= SNAPSHOT_PUBLISH_INTERVAL_MS) {
            this.publishNow();
        } else if (!this.publishTimer) {
            this.publishTimer = setTimeout(() => this.publishNow(), SNAPSHOT_PUBLISH_INTERVAL_MS - (now - this.lastPublishedAt));
        }

        if (now - this.lastPersistedAt >= SNAPSHOT_PERSIST_INTERVAL_MS) {
            this.persistNow();
        } else if (!this.persistTimer) {
            this.persistTimer = setTimeout(() => this.persistNow(), SNAPSHOT_PERSIST_INTERVAL_MS - (now - this.lastPersistedAt));
        }
    }

    /** Publishes the latest snapshot immediately and waits for pending writes. */
    async flush() {
        this.publishNow();
        await this.pending;
    }

    /** Persists the progress now (also when nothing changed), marking the run as alive. */
    heartbeat() {
        this.persistNow();
    }

    dispose() {
        clearTimeout(this.publishTimer);
        clearTimeout(this.persistTimer);
        this.publishTimer = undefined;
        this.persistTimer = undefined;
    }

    private publishNow() {
        clearTimeout(this.publishTimer);
        this.publishTimer = undefined;
        const snapshot = this.latest;
        if (!snapshot) {
            return;
        }
        this.lastPublishedAt = Date.now();
        this.pending = this.pending.then(() => publishSnapshot(snapshot)).catch((error) => {
            logger.warn(`Failed to publish snapshot of question ${this.questionId}`, error);
        });
    }

    private persistNow() {
        clearTimeout(this.persistTimer);
        this.persistTimer = undefined;
        const snapshot = this.latest;
        if (!snapshot || snapshot.state !== 'PROCESSING') {
            return;
        }
        this.lastPersistedAt = Date.now();
        const progress = this.getProgress?.();
        // A heartbeat without new progress only updates the usage.
        const changed = snapshot.version !== this.persistedVersion;
        this.persistedVersion = snapshot.version;
        this.pending = this.pending.then(() => __unsafePrisma.deepSearchQuestion.updateMany({
            where: { id: this.questionId, state: 'PROCESSING' },
            data: {
                ...(changed ? {
                    messages: (snapshot.message ? [snapshot.message] : []) as unknown as Prisma.InputJsonValue,
                    sources: snapshot.sources as unknown as Prisma.InputJsonValue,
                    stepCount: snapshot.stepCount,
                } : {}),
                ...progress,
                updatedAt: new Date(),
            },
        })).catch((error) => {
            logger.warn(`Failed to persist progress of question ${this.questionId}`, error);
        });
    }
}

export const publishSnapshot = async (snapshot: QuestionSnapshot) => {
    const redis = getRedis();
    await redis.set(questionSnapshotKey(snapshot.questionId), JSON.stringify(snapshot), 'EX', SNAPSHOT_TTL_SECONDS);
    await redis.publish(questionUpdatesChannel(snapshot.questionId), String(snapshot.version));
};

export const getLatestSnapshot = async (questionId: string): Promise<QuestionSnapshot | undefined> => {
    const raw = await getRedis().get(questionSnapshotKey(questionId));
    return raw ? JSON.parse(raw) as QuestionSnapshot : undefined;
};

/**
 * Builds the snapshot of a question, preferring the live snapshot in Redis
 * while the question is active. The stored state wins over the live one: it
 * may have changed without a run (e.g. a paused question was resumed). The
 * caller must have authorized access to the question.
 */
export const getSnapshotFromQuestion = async (question: DeepSearchQuestion): Promise<QuestionSnapshot> => {
    const active = isActiveState(question.state);
    const live = active
        ? await getLatestSnapshot(question.id).catch(() => undefined)
        : undefined;
    // The batches a paused question waits for (their progress is in the database).
    const fanout = active ? await getActiveBatchSummaries(question.id) : [];
    if (live) {
        return { ...live, state: question.state, fanout: fanout.length > 0 ? fanout : undefined };
    }
    const messages = question.messages as unknown as QuestionSnapshot['message'][];
    return {
        ...(fanout.length > 0 ? { fanout } : {}),
        questionId: question.id,
        version: 0,
        state: question.state,
        message: messages[messages.length - 1],
        sources: question.sources as unknown as LedgerEntry[],
        stepCount: question.stepCount,
        errorCode: (question.errorCode ?? undefined) as DeepSearchErrorCode | undefined,
        errorMessage: question.errorMessage ?? undefined,
    };
};

/**
 * Publishes the current state of a question after a change made outside of a
 * run (e.g. a paused question was resumed, an interrupted run was requeued),
 * keeping the progress of the latest snapshot.
 */
export const publishQuestionState = async (questionId: string) => {
    const question = await __unsafePrisma.deepSearchQuestion.findUnique({ where: { id: questionId } });
    if (!question) {
        return;
    }
    const snapshot = await getSnapshotFromQuestion(question);
    await publishSnapshot({ ...snapshot, version: nextSnapshotVersion(snapshot.version) });
};
