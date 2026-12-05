import * as Sentry from "@sentry/node";
import { PrismaClient, SweepRunStatus } from "@sourcebot/db";
import { createLogger, env } from "@sourcebot/shared";
import { Job, Queue, Worker } from "bullmq";
import { existsSync } from "fs";
import { readdir, rm, stat } from "fs/promises";
import { Redis } from "ioredis";
import path from "path";
import Redlock from "redlock";
import { WORKER_STOP_GRACEFUL_TIMEOUT_MS } from "../constants.js";
import { ExtractorPool } from "./extractors/pool.js";
import { executeRun, SHUTDOWN_REASON } from "./runner.js";

const logger = createLogger("sweep-manager");
const QUEUE_NAME = "sweep-run-queue";
/** Same key as RepoIndexManager's per-repo lock, so that exports never overlap fetches or cleanups. */
const repoLockKey = (repoId: number) => `bullmq:repo-index-queue:lock:repo:${repoId}`;
const LOCK_TTL_MS = 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

type JobPayload = { runId: string; retry?: boolean };

/**
 * Schedules and executes sweep runs.
 * @see design-docs/audit-mode-tech-design-v0.2.md §11
 */
export class SweepManager {
    private queue: Queue<JobPayload>;
    private worker: Worker<JobPayload>;
    private pool: ExtractorPool;
    private redlock: Redlock;
    private running = new Map<string, AbortController>();
    private cleanupInterval?: NodeJS.Timeout;
    readonly dataDir: string;

    static isEnabled() {
        return env.SOURCEBOT_SWEEP_ENABLED === "true";
    }

    constructor(private db: PrismaClient, redis: Redis) {
        this.dataDir = path.join(env.DATA_CACHE_DIR, "sweeps");
        this.pool = new ExtractorPool(Math.max(1, env.SOURCEBOT_SWEEP_MAX_CONCURRENCY), env.SOURCEBOT_SWEEP_FILE_TIMEOUT_MS);
        this.redlock = new Redlock([redis], {
            retryCount: 240,
            retryDelay: 5000,
            automaticExtensionThreshold: LOCK_TTL_MS / 2,
        });
        this.queue = new Queue<JobPayload>(QUEUE_NAME, {
            connection: redis,
            defaultJobOptions: { removeOnComplete: true, removeOnFail: env.REDIS_REMOVE_ON_FAIL, attempts: 1 },
        });
        this.worker = new Worker<JobPayload>(QUEUE_NAME, this.runJob.bind(this), {
            connection: redis,
            // Runs execute one at a time; repositories within a run are processed in parallel.
            concurrency: 1,
            lockDuration: 1000 * 60 * 5,
            maxStalledCount: 0,
        });
        this.worker.on("error", (error) => logger.error("Sweep worker error:", error));
        this.worker.on("failed", (job, error) => logger.error(`Sweep job ${job?.id} failed:`, error));
    }

    async start() {
        await this.recoverInterruptedRuns();
        this.cleanupInterval = setInterval(() => {
            void this.cleanupSnapshots();
        }, CLEANUP_INTERVAL_MS);
    }

    /** Queues a run created (and confirmed) by the web app. */
    async enqueue(runId: string, retry = false) {
        await this.queue.add("sweep-run", { runId, retry }, { jobId: `${runId}:${Date.now()}` });
    }

    async cancel(runId: string) {
        await this.db.sweepRun.update({ where: { id: runId }, data: { cancelRequested: true } });
        this.running.get(runId)?.abort();
        // Queued runs are cancelled when their job starts.
    }

    private async runJob(job: Job<JobPayload>) {
        const { runId, retry } = job.data;
        const run = await this.db.sweepRun.findUnique({ where: { id: runId } });
        if (!run) {
            return;
        }
        if (run.cancelRequested) {
            await this.db.sweepRun.update({ where: { id: runId }, data: { status: SweepRunStatus.CANCELLED, finishedAt: new Date() } });
            return;
        }
        if (run.status !== SweepRunStatus.QUEUED) {
            logger.warn(`Sweep run ${runId} is ${run.status}, not QUEUED. Skipping.`);
            return;
        }

        const controller = new AbortController();
        this.running.set(runId, controller);
        try {
            const status = await executeRun({
                prisma: this.db,
                runId,
                pool: this.pool,
                signal: controller.signal,
                dataDir: this.dataDir,
                concurrency: env.SOURCEBOT_SWEEP_MAX_CONCURRENCY,
                maxFileBytes: env.SOURCEBOT_SWEEP_MAX_FILE_BYTES,
                maxRecords: env.SOURCEBOT_SWEEP_MAX_RECORDS_PER_RUN,
                queryTimeoutMs: env.SOURCEBOT_SWEEP_QUERY_TIMEOUT_MS,
                withRepoLock: (repoId, fn) => this.redlock.using([repoLockKey(repoId)], LOCK_TTL_MS, () => fn()),
                retry,
            });
            logger.info(`Sweep run ${runId} finished: ${status}`);
        } catch (error) {
            Sentry.captureException(error);
            throw error;
        } finally {
            this.running.delete(runId);
        }
    }

    /** Runs left RUNNING by a crash or restart are queued again (their repositories are re-processed). */
    private async recoverInterruptedRuns() {
        const runs = await this.db.sweepRun.findMany({ where: { status: SweepRunStatus.RUNNING } });
        for (const run of runs) {
            logger.info(`Re-queueing interrupted sweep run ${run.id}`);
            await this.db.sweepRun.update({ where: { id: run.id }, data: { status: SweepRunStatus.QUEUED } });
            await this.enqueue(run.id);
        }
    }

    /** Removes leftover snapshot directories of finished runs. */
    private async cleanupSnapshots() {
        if (!existsSync(this.dataDir)) {
            return;
        }
        const retentionMs = env.SOURCEBOT_SWEEP_SNAPSHOT_RETENTION_HOURS * 60 * 60 * 1000;
        for (const runId of await readdir(this.dataDir)) {
            if (this.running.has(runId)) {
                continue;
            }
            const dir = path.join(this.dataDir, runId);
            try {
                const info = await stat(dir);
                if (Date.now() - info.mtimeMs > retentionMs) {
                    await rm(dir, { recursive: true, force: true });
                }
            } catch (error) {
                logger.warn(`Failed to clean up ${dir}:`, error);
            }
        }
    }

    async dispose() {
        clearInterval(this.cleanupInterval);
        for (const controller of this.running.values()) {
            controller.abort(SHUTDOWN_REASON);
        }
        await this.worker.close();
        await Promise.race([
            this.queue.close(),
            new Promise((resolve) => setTimeout(resolve, WORKER_STOP_GRACEFUL_TIMEOUT_MS)),
        ]);
        await this.pool.dispose();
    }
}
