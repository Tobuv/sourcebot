import 'server-only';
import { createLogger } from "@sourcebot/shared";
import { __unsafePrisma } from "@/prisma";
import { Prisma } from "@sourcebot/db";
import {
    questionSnapshotKey,
    questionUpdatesChannel,
    SNAPSHOT_PERSIST_INTERVAL_MS,
    SNAPSHOT_PUBLISH_INTERVAL_MS,
    SNAPSHOT_TTL_SECONDS,
} from "../constants";
import { getRedis } from "../redis.server";
import type { QuestionSnapshot } from "../types";

const logger = createLogger('deepsearch-events');

/**
 * Publishes the progress of a running question:
 * - the latest snapshot is stored in Redis and subscribers are notified (throttled);
 * - the running state is written to the database less often, so that progress
 *   survives a Redis restart and can be shown by polling clients.
 */
export class SnapshotPublisher {
    private version = 0;
    private latest: QuestionSnapshot | undefined;
    private lastPublishedAt = 0;
    private lastPersistedAt = 0;
    private publishTimer: NodeJS.Timeout | undefined;
    private persistTimer: NodeJS.Timeout | undefined;
    private pending: Promise<unknown> = Promise.resolve();

    constructor(private readonly questionId: string) { }

    update(snapshot: Omit<QuestionSnapshot, 'version' | 'questionId'>, { force = false } = {}) {
        this.version += 1;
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
        this.pending = this.pending.then(() => __unsafePrisma.deepSearchQuestion.updateMany({
            where: { id: this.questionId, state: 'PROCESSING' },
            data: {
                messages: (snapshot.message ? [snapshot.message] : []) as unknown as Prisma.InputJsonValue,
                sources: snapshot.sources as unknown as Prisma.InputJsonValue,
                stepCount: snapshot.stepCount,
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
