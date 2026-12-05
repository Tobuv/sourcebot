import { Prisma, PrismaClient, Repo, SweepFileStatus, SweepRunRepoStatus, SweepRunStatus, SweepStatus, UserWithAccounts } from "@sourcebot/db";
import {
    canonicalHash,
    createGlobMatcher,
    createLogger,
    getRepoPath,
    getRepoPermissionFilterForUser,
    isRepoPermissionEnforced,
    RepoGapReason,
    SOURCEBOT_VERSION,
    SweepPlan,
    sweepPlanSchema,
    SweepRunStats,
} from "@sourcebot/shared";
import { readFile, rm } from "fs/promises";
import pLimit from "p-limit";
import path from "path";
import { FileResult } from "./extractors/index.js";
import { ExtractorPool } from "./extractors/pool.js";
import { resolveCommit } from "./git.js";
import { buildRunRelations, executeReadOnly, prepareQuery, QueryColumn } from "./sql.js";
import { exportRepoSnapshot, safeJoin, ScopeFile } from "./snapshot.js";

const logger = createLogger("sweep-runner");

const BATCH_SIZE = 1000;
/** Derive steps producing more rows than this fail (they are materialized in the database). */
const MAX_DERIVED_ROWS = 200_000;
/** The stage name used for scope level file statuses (system skips, files no stage processes). */
export const SCOPE_STAGE = "-";

/** Abort reason used when the backend shuts down (the run resumes after a restart). */
export const SHUTDOWN_REASON = "shutdown";

export const EXECUTOR_VERSIONS = {
    sourcebot: SOURCEBOT_VERSION,
    declarativeExtractors: 1,
};

export type RunOptions = {
    prisma: PrismaClient;
    runId: string;
    pool: ExtractorPool;
    signal: AbortSignal;
    /** Root directory for snapshots (`<dataDir>/<runId>/snapshot/<repoId>`). */
    dataDir: string;
    concurrency: number;
    maxFileBytes: number;
    maxRecords: number;
    queryTimeoutMs: number;
    /** Runs `fn` while holding the repository's lock (prevents fetch / cleanup during export). */
    withRepoLock: <T>(repoId: number, fn: () => Promise<T>) => Promise<T>;
    /** Only re-process repositories with errors or gaps. */
    retry?: boolean;
};

class RecordLimitError extends Error { }

type RepoCounters = {
    filesTotal: number;
    filesInScope: number;
    processed: number;
    skipped: number;
    errors: number;
    countMismatch: number;
    zeroRecords: number;
    records: number;
    outOfScopeCandidates: number;
    unexplainedCandidates: number;
};

const emptyCounters = (): RepoCounters => ({
    filesTotal: 0, filesInScope: 0, processed: 0, skipped: 0, errors: 0, countMismatch: 0,
    zeroRecords: 0, records: 0, outOfScopeCandidates: 0, unexplainedCandidates: 0,
});

/**
 * Executes a sweep run: re-checks permissions, exports snapshots, runs every stage on every
 * file, materializes derive steps and the comparison, and decides the run status.
 */
export const executeRun = async (options: RunOptions): Promise<SweepRunStatus> => {
    const { prisma, runId, signal } = options;

    const run = await prisma.sweepRun.findUniqueOrThrow({
        where: { id: runId },
        include: { sweep: true, repos: true },
    });
    const planVersion = await prisma.sweepPlanVersion.findUniqueOrThrow({
        where: { sweepId_version: { sweepId: run.sweepId, version: run.planVersion } },
    });

    // The plan must be exactly what the user confirmed.
    if (planVersion.planHash !== run.confirmedPlanHash || canonicalHash(planVersion.plan) !== run.confirmedPlanHash) {
        await finishRun(prisma, runId, run.sweepId, SweepRunStatus.FAILED, null, "The plan does not match the confirmed plan.");
        return SweepRunStatus.FAILED;
    }
    const plan = sweepPlanSchema.parse(planVersion.plan);

    await prisma.sweepRun.update({
        where: { id: runId },
        data: { status: SweepRunStatus.RUNNING, startedAt: run.startedAt ?? new Date(), error: null, executorVersions: EXECUTOR_VERSIONS },
    });
    await prisma.sweep.update({ where: { id: run.sweepId }, data: { status: SweepStatus.RUNNING } });

    const runDir = path.join(options.dataDir, runId);

    try {
        // Permission re-check: repositories the user can no longer access are not exported.
        const user = await prisma.user.findUnique({ where: { id: run.confirmedById }, include: { accounts: true } });
        const accessibleIds = await getAccessibleRepoIds(prisma, run.sweep.orgId, run.repoIds, user);

        const existing = new Map(run.repos.map((r) => [r.repoId, r]));
        const repos = await prisma.repo.findMany({ where: { id: { in: run.repoIds } } });
        const reposById = new Map(repos.map((r) => [r.id, r]));

        const toProcess = run.repoIds.filter((repoId) => {
            if (!options.retry) {
                return true;
            }
            const state = existing.get(repoId);
            return !state || state.status !== SweepRunRepoStatus.DONE || state.errors > 0 || state.gapReason !== null;
        });

        // Make sure every repository has a row, reset the ones being (re-)processed.
        for (const repoId of toProcess) {
            await resetRepo(prisma, runId, repoId, reposById.get(repoId)?.name ?? existing.get(repoId)?.repoName ?? `#${repoId}`);
        }

        let totalRecords = options.retry
            ? await prisma.sweepRecord.count({ where: { runId } })
            : 0;
        const addRecords = (n: number) => {
            totalRecords += n;
            if (totalRecords > options.maxRecords) {
                throw new RecordLimitError(`The run extracted more than ${options.maxRecords} records.`);
            }
        };

        const limit = pLimit(Math.max(1, options.concurrency));
        await Promise.all(toProcess.map((repoId) => limit(async () => {
            signal.throwIfAborted();
            const repo = reposById.get(repoId);
            if (!repo) {
                await setRepoGap(prisma, runId, repoId, "repo_not_found");
                return;
            }
            if (!accessibleIds.has(repoId)) {
                await setRepoGap(prisma, runId, repoId, "permission_revoked");
                return;
            }
            try {
                await processRepo({ ...options, plan, repo, runDir, addRecords });
            } catch (error) {
                if (signal.aborted || error instanceof RecordLimitError) {
                    throw error;
                }
                logger.error(`Sweep run ${runId}: repository ${repo.name} failed`, error);
                await prisma.sweepRunRepo.update({
                    where: { runId_repoId: { runId, repoId } },
                    data: { status: SweepRunRepoStatus.ERROR, gapReason: "snapshot_failed", error: messageOf(error) },
                });
            }
        })));

        signal.throwIfAborted();

        const derived = await materializeDerived(prisma, runId, plan, options.queryTimeoutMs);
        const stats = await computeStats(prisma, runId, plan, derived);
        const status = decideStatus(stats);
        await finishRun(prisma, runId, run.sweepId, status, stats, null);
        return status;
    } catch (error) {
        if (signal.aborted && signal.reason === SHUTDOWN_REASON) {
            // Left RUNNING: the run is re-queued when the backend starts again.
            return SweepRunStatus.RUNNING;
        }
        if (signal.aborted) {
            await finishRun(prisma, runId, run.sweepId, SweepRunStatus.CANCELLED, null, "The run was cancelled.");
            return SweepRunStatus.CANCELLED;
        }
        logger.error(`Sweep run ${runId} failed`, error);
        await finishRun(prisma, runId, run.sweepId, SweepRunStatus.FAILED, null, messageOf(error));
        return SweepRunStatus.FAILED;
    } finally {
        // Snapshots are only needed while the run executes (a retry re-exports).
        await rm(path.join(runDir, "snapshot"), { recursive: true, force: true }).catch(() => { });
    }
};

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 4000);

export const getAccessibleRepoIds = async (
    prisma: PrismaClient,
    orgId: number,
    repoIds: number[],
    user: UserWithAccounts | null,
): Promise<Set<number>> => {
    if (!user) {
        return new Set();
    }
    const repos = await prisma.repo.findMany({
        where: {
            id: { in: repoIds },
            orgId,
            ...(isRepoPermissionEnforced() ? getRepoPermissionFilterForUser(user) : {}),
        },
        select: { id: true },
    });
    return new Set(repos.map((r) => r.id));
};

const resetRepo = async (prisma: PrismaClient, runId: string, repoId: number, repoName: string) => {
    await prisma.$transaction([
        prisma.sweepFile.deleteMany({ where: { runId, repoId } }),
        prisma.sweepRecord.deleteMany({ where: { runId, repoId } }),
        prisma.sweepScopeCandidate.deleteMany({ where: { runId, repoId } }),
        prisma.sweepRunRepo.upsert({
            where: { runId_repoId: { runId, repoId } },
            create: { runId, repoId, repoName, status: SweepRunRepoStatus.PENDING },
            update: { repoName, status: SweepRunRepoStatus.PENDING, gapReason: null, error: null, commit: null, ...emptyCounters() },
        }),
    ]);
};

const setRepoGap = async (prisma: PrismaClient, runId: string, repoId: number, gapReason: RepoGapReason) => {
    await prisma.sweepRunRepo.update({
        where: { runId_repoId: { runId, repoId } },
        data: { status: SweepRunRepoStatus.SKIPPED, gapReason },
    });
};

const processRepo = async ({
    prisma, runId, plan, repo, runDir, pool, signal, maxFileBytes, withRepoLock, addRecords,
}: RunOptions & { plan: SweepPlan; repo: Repo; runDir: string; addRecords: (n: number) => void }) => {
    const where = { runId_repoId: { runId, repoId: repo.id } };
    const { path: repoPath } = getRepoPath(repo);

    await prisma.sweepRunRepo.update({ where, data: { status: SweepRunRepoStatus.SNAPSHOTTING } });

    const snapshotDir = path.join(runDir, "snapshot", String(repo.id));
    const exported = await withRepoLock(repo.id, async () => {
        let commit: string | null;
        if (plan.scope.ref) {
            commit = await resolveCommit(repoPath, plan.scope.ref, signal);
            if (!commit) {
                return { gap: "ref_not_found" as const };
            }
        } else {
            commit = repo.indexedCommitHash;
            if (!commit) {
                return { gap: "not_indexed" as const };
            }
        }
        const snapshot = await exportRepoSnapshot({ repoPath, commit, plan, destDir: snapshotDir, maxFileBytes, signal });
        return { snapshot };
    });

    if ("gap" in exported) {
        await setRepoGap(prisma, runId, repo.id, exported.gap!);
        return;
    }
    const { snapshot } = exported;
    const counters = emptyCounters();
    counters.filesTotal = snapshot.filesTotal;
    counters.filesInScope = snapshot.files.length;

    // Layer 1 results.
    for (let i = 0; i < snapshot.candidates.length; i += BATCH_SIZE) {
        await prisma.sweepScopeCandidate.createMany({
            data: snapshot.candidates.slice(i, i + BATCH_SIZE).map((c) => ({
                runId, repoId: repo.id, path: c.path, inScope: c.inScope, explainedBy: c.explainedBy ?? null,
            })),
        });
    }
    counters.outOfScopeCandidates = snapshot.candidates.filter((c) => !c.inScope).length;
    counters.unexplainedCandidates = snapshot.candidates.filter((c) => !c.inScope && !c.explainedBy).length;

    await prisma.sweepRunRepo.update({
        where,
        data: { status: SweepRunRepoStatus.RUNNING, commit: snapshot.commit, filesTotal: counters.filesTotal, filesInScope: counters.filesInScope },
    });

    const fileRows: Prisma.SweepFileCreateManyInput[] = [];
    const recordRows: Prisma.SweepRecordCreateManyInput[] = [];
    const flush = async (force = false) => {
        if (fileRows.length >= BATCH_SIZE || force) {
            await prisma.sweepFile.createMany({ data: fileRows.splice(0) });
        }
        if (recordRows.length >= BATCH_SIZE || force) {
            await prisma.sweepRecord.createMany({ data: recordRows.splice(0) });
        }
    };

    // System skips and files no stage processes are recorded at the scope level.
    const stageMatchers = plan.stages.map((stage) => ({
        stage,
        matches: stage.fileFilter ? createGlobMatcher(stage.fileFilter) : () => true,
    }));

    const workFiles: ScopeFile[] = [];
    for (const file of snapshot.files) {
        if (file.systemSkip) {
            counters.skipped++;
            fileRows.push({ runId, stage: SCOPE_STAGE, repoId: repo.id, path: file.path, blobId: file.oid, size: file.size, status: SweepFileStatus.SKIPPED, reason: file.systemSkip });
            continue;
        }
        if (!stageMatchers.some((m) => m.matches(file.path))) {
            counters.errors++;
            fileRows.push({ runId, stage: SCOPE_STAGE, repoId: repo.id, path: file.path, blobId: file.oid, size: file.size, status: SweepFileStatus.ERROR, reason: "no_stage", message: "No stage's fileFilter matches this file." });
            continue;
        }
        workFiles.push(file);
    }

    const allowedSkipReasons = plan.allowedSkipReasons.map((r) => r.code);
    let processedSinceUpdate = 0;

    for (const { stage, matches } of stageMatchers) {
        const files = workFiles.filter((f) => matches(f.path));
        // Read and extract with bounded parallelism (the pool bounds CPU usage).
        const fileLimit = pLimit(4);
        const results = files.map((file) => fileLimit(async (): Promise<[ScopeFile, FileResult]> => {
            signal.throwIfAborted();
            let content: Buffer;
            try {
                content = await readFile(safeJoin(snapshotDir, file.path));
            } catch (error) {
                return [file, { status: "ERROR", reason: "no_result", message: `The snapshot file could not be read: ${messageOf(error)}` }];
            }
            return [file, await pool.run({ stage, allowedSkipReasons, path: file.path, content })];
        }));
        // Results are consumed in order below; avoid unhandled rejections for the rest when one fails (e.g. on cancel).
        results.forEach((p) => p.catch(() => { }));

        for (const promise of results) {
            const [file, result] = await promise;
            const base = { runId, stage: stage.name, repoId: repo.id, path: file.path, blobId: file.oid, size: file.size };
            const records = result.status === "PROCESSED" ? result.records : result.status === "ERROR" ? result.records ?? [] : [];

            if (result.status === "PROCESSED") {
                counters.processed++;
                if (records.length === 0) {
                    counters.zeroRecords++;
                }
                fileRows.push({ ...base, status: SweepFileStatus.PROCESSED, expectedCount: result.expectedCount, actualCount: records.length });
            } else if (result.status === "SKIPPED") {
                counters.skipped++;
                fileRows.push({ ...base, status: SweepFileStatus.SKIPPED, reason: result.reason, message: result.message ?? null, expectedCount: result.expectedCount });
            } else {
                counters.errors++;
                if (result.reason === "count_mismatch") {
                    counters.countMismatch++;
                }
                fileRows.push({ ...base, status: SweepFileStatus.ERROR, reason: result.reason, message: result.message, expectedCount: result.expectedCount ?? null, actualCount: records.length });
            }

            if (records.length > 0) {
                addRecords(records.length);
                counters.records += records.length;
                for (const record of records) {
                    recordRows.push({
                        runId, stage: stage.name, repoId: repo.id, repoName: repo.name, commit: snapshot.commit, path: file.path,
                        lineStart: record.lineStart, lineEnd: record.lineEnd, raw: record.raw,
                        data: record.data as Prisma.InputJsonValue, dataHash: canonicalHash(record.data),
                    });
                }
            }

            await flush();
            if (++processedSinceUpdate >= 200) {
                processedSinceUpdate = 0;
                await prisma.sweepRunRepo.update({ where, data: { ...counters } });
            }
        }
    }

    await flush(true);
    await prisma.sweepRunRepo.update({ where, data: { ...counters, status: SweepRunRepoStatus.DONE } });
};

type DerivedResult = SweepRunStats["derived"][number];

const materializeDerived = async (prisma: PrismaClient, runId: string, plan: SweepPlan, timeoutMs: number): Promise<DerivedResult[]> => {
    await prisma.sweepDerived.deleteMany({ where: { runId } });
    const stageNames = plan.stages.map((s) => s.name);
    const results: DerivedResult[] = [];
    const steps = [...plan.derive, { name: "comparison", sql: plan.comparison.sql }];

    for (const step of steps) {
        // Later steps only see earlier steps that succeeded.
        const available = results.filter((r) => !r.error).map((r) => ({ name: r.name, columns: r.columns as QueryColumn[] }));
        try {
            const sql = await prepareQuery(step.sql, buildRunRelations(runId, stageNames, available), plan.params);
            const result = await executeReadOnly(prisma, sql, { timeoutMs, maxRows: MAX_DERIVED_ROWS });
            if (result.truncated) {
                throw new Error(`The step returned ${result.totalRows} rows (limit ${MAX_DERIVED_ROWS}).`);
            }
            for (let i = 0; i < result.rows.length; i += BATCH_SIZE) {
                await prisma.sweepDerived.createMany({
                    data: result.rows.slice(i, i + BATCH_SIZE).map((row, j) => ({
                        runId, name: step.name, rowNo: i + j, data: row as Prisma.InputJsonValue,
                    })),
                });
            }
            results.push({ name: step.name, columns: result.columns, rows: result.rows.length });
        } catch (error) {
            results.push({ name: step.name, columns: [], rows: 0, error: messageOf(error) });
        }
    }
    return results;
};

export const computeStats = async (prisma: PrismaClient, runId: string, plan: SweepPlan, derived: DerivedResult[]): Promise<SweepRunStats> => {
    const repos = await prisma.sweepRunRepo.findMany({ where: { runId } });
    const byStatusReason = await prisma.sweepFile.groupBy({
        by: ["status", "reason"],
        where: { runId },
        _count: { _all: true },
    });
    const recordsByStage = await prisma.sweepRecord.groupBy({ by: ["stage"], where: { runId }, _count: { _all: true } });
    const inScopeWithoutSignature = await prisma.sweepScopeCandidate.count({ where: { runId, inScope: true } });

    const skippedByReason: Record<string, number> = {};
    const errorsByReason: Record<string, number> = {};
    for (const row of byStatusReason) {
        const reason = row.reason ?? "unknown";
        if (row.status === SweepFileStatus.SKIPPED) {
            skippedByReason[reason] = (skippedByReason[reason] ?? 0) + row._count._all;
        }
        if (row.status === SweepFileStatus.ERROR) {
            errorsByReason[reason] = (errorsByReason[reason] ?? 0) + row._count._all;
        }
    }
    const sum = (f: (r: typeof repos[number]) => number) => repos.reduce((acc, r) => acc + f(r), 0);
    const comparison = derived.find((d) => d.name === "comparison");

    return {
        repos: repos.length,
        reposWithGaps: repos.filter((r) => r.gapReason !== null).length,
        filesTotal: sum((r) => r.filesTotal),
        filesInScope: sum((r) => r.filesInScope),
        processed: sum((r) => r.processed),
        skipped: sum((r) => r.skipped),
        skippedByReason,
        errors: sum((r) => r.errors),
        errorsByReason,
        countMismatch: sum((r) => r.countMismatch),
        zeroRecords: sum((r) => r.zeroRecords),
        records: sum((r) => r.records),
        recordsByStage: Object.fromEntries(recordsByStage.map((r) => [r.stage, r._count._all])),
        outOfScopeCandidates: sum((r) => r.outOfScopeCandidates),
        unexplainedCandidates: sum((r) => r.unexplainedCandidates),
        inScopeWithoutSignature,
        stagesWithoutCountCheck: plan.stages.filter((s) => !s.expectedCount).map((s) => s.name),
        derived,
        comparisonRows: comparison && !comparison.error ? comparison.rows : null,
    };
};

/** SUCCEEDED only when every gap has an accepted reason. */
export const decideStatus = (stats: SweepRunStats): SweepRunStatus => {
    const hasGaps = stats.errors > 0
        || stats.reposWithGaps > 0
        || stats.unexplainedCandidates > 0
        || stats.derived.some((d) => d.error);
    return hasGaps ? SweepRunStatus.PARTIAL : SweepRunStatus.SUCCEEDED;
};

const finishRun = async (
    prisma: PrismaClient,
    runId: string,
    sweepId: string,
    status: SweepRunStatus,
    stats: SweepRunStats | null,
    error: string | null,
) => {
    await prisma.sweepRun.update({
        where: { id: runId },
        data: {
            status,
            error,
            finishedAt: new Date(),
            ...(stats ? { stats: stats as unknown as Prisma.InputJsonValue } : {}),
        },
    });
    // The sweep waits for the user's review unless a newer run has started meanwhile.
    const latest = await prisma.sweepRun.findFirst({ where: { sweepId }, orderBy: { createdAt: "desc" }, select: { id: true } });
    if (latest?.id === runId) {
        await prisma.sweep.update({
            where: { id: sweepId },
            data: { status: status === SweepRunStatus.CANCELLED ? SweepStatus.DRAFT : SweepStatus.REVIEW },
        });
    }
};
