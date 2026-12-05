import 'server-only';

import { getAuditService } from "@/ee/features/audit/factory";
import { ErrorCode } from "@/lib/errorCodes";
import { notFound, ServiceError } from "@/lib/serviceError";
import { Org, Prisma, PrismaClient, Sweep, SweepRunStatus, SweepStatus, UserWithAccounts } from "@sourcebot/db";
import { canonicalHash, env, SweepPlan, sweepPlanSchema, SweepRunStats, sweepRunStatsSchema } from "@sourcebot/shared";
import { StatusCodes } from "http-status-codes";
import {
    cancelRunWithWorker,
    queryRunWithWorker,
    QueryResult,
    retryRunWithWorker,
    startRunWithWorker,
    validatePlanWithWorker,
    WorkerError,
} from "./workerClient";

const auditService = getAuditService();

export type SweepAuthContext = {
    user: UserWithAccounts;
    org: Org;
    /** User scoped prisma client (repository visibility is enforced). */
    prisma: PrismaClient;
};

export type SweepAccess = 'owner' | 'viewer';

const ACTIVE_RUN_STATUSES: SweepRunStatus[] = [SweepRunStatus.QUEUED, SweepRunStatus.RUNNING];

export const isSweepEnabled = () => env.SOURCEBOT_SWEEP_ENABLED === 'true';

const sweepDisabled = (): ServiceError => ({
    statusCode: StatusCodes.FORBIDDEN,
    errorCode: ErrorCode.INSUFFICIENT_PERMISSIONS,
    message: 'Sweeps are disabled. Set SOURCEBOT_SWEEP_ENABLED=true to enable them.',
});

const badRequest = (message: string): ServiceError => ({
    statusCode: StatusCodes.BAD_REQUEST,
    errorCode: ErrorCode.INVALID_REQUEST_BODY,
    message,
});

const conflict = (message: string): ServiceError => ({
    statusCode: StatusCodes.CONFLICT,
    errorCode: ErrorCode.INVALID_REQUEST_BODY,
    message,
});

const forbidden = (message = 'Only the creator of the sweep can do this.'): ServiceError => ({
    statusCode: StatusCodes.FORBIDDEN,
    errorCode: ErrorCode.INSUFFICIENT_PERMISSIONS,
    message,
});

const workerFailure = (error: unknown): ServiceError => ({
    statusCode: error instanceof WorkerError && error.status < 500 ? error.status : StatusCodes.SERVICE_UNAVAILABLE,
    errorCode: ErrorCode.UNEXPECTED_ERROR,
    message: error instanceof Error ? error.message : String(error),
});

/**
 * The creator of a sweep can do everything. Users who can read the chat the sweep belongs
 * to can view it (records are still filtered by their repository access).
 */
export const getSweepAccess = async (sweep: Sweep, ctx: SweepAuthContext): Promise<SweepAccess | undefined> => {
    if (sweep.orgId !== ctx.org.id) {
        return undefined;
    }
    if (sweep.createdById === ctx.user.id) {
        return 'owner';
    }
    if (!sweep.chatId) {
        return undefined;
    }
    const chat = await ctx.prisma.chat.findUnique({ where: { id: sweep.chatId } });
    if (!chat) {
        return undefined;
    }
    if (chat.visibility === 'PUBLIC') {
        return 'viewer';
    }
    const share = await ctx.prisma.chatAccess.findUnique({ where: { chatId_userId: { chatId: chat.id, userId: ctx.user.id } } });
    return share ? 'viewer' : undefined;
};

const loadSweep = async (sweepId: string, ctx: SweepAuthContext, required: SweepAccess) => {
    const sweep = await ctx.prisma.sweep.findUnique({ where: { id: sweepId } });
    if (!sweep) {
        return notFound('Sweep not found');
    }
    const access = await getSweepAccess(sweep, ctx);
    if (!access) {
        return notFound('Sweep not found');
    }
    if (required === 'owner' && access !== 'owner') {
        return forbidden();
    }
    return { sweep, access };
};

const loadRun = async (runId: string, ctx: SweepAuthContext, required: SweepAccess) => {
    const run = await ctx.prisma.sweepRun.findUnique({ where: { id: runId } });
    if (!run) {
        return notFound('Run not found');
    }
    const loaded = await loadSweep(run.sweepId, ctx, required);
    if ('statusCode' in loaded) {
        return loaded;
    }
    return { ...loaded, run };
};

/** Ids of the repositories the user can access, among `repoIds`. */
const getAccessibleRepoIds = async (ctx: SweepAuthContext, repoIds: number[]) => {
    const repos = await ctx.prisma.repo.findMany({ where: { id: { in: repoIds }, orgId: ctx.org.id }, select: { id: true } });
    return new Set(repos.map((r) => r.id));
};

const audit = async (ctx: SweepAuthContext, action: string, sweepId: string, message: string) => {
    await auditService.createAudit({
        action,
        actor: { id: ctx.user.id, type: 'user' },
        target: { id: sweepId, type: 'sweep' },
        orgId: ctx.org.id,
        metadata: { message },
    });
};

/** The latest sweep of a chat. */
export const getChatSweep = async (chatId: string, ctx: SweepAuthContext) => {
    return ctx.prisma.sweep.findFirst({
        where: { chatId, orgId: ctx.org.id },
        orderBy: { createdAt: 'desc' },
    });
};

export type SubmitPlanResult = {
    sweepId: string;
    version: number;
    planHash: string;
    repoCount: number;
};

/**
 * Validates a plan and stores it as a new version of the chat's sweep (creating the sweep if
 * needed). The repositories are resolved now so that the confirmed plan names them exactly.
 */
export const submitPlan = async ({ chatId, plan: input, selectedRepos, ctx }: {
    chatId: string;
    plan: unknown;
    selectedRepos: string[];
    ctx: SweepAuthContext;
}): Promise<SubmitPlanResult | ServiceError> => {
    if (!isSweepEnabled()) {
        return sweepDisabled();
    }
    const chat = await ctx.prisma.chat.findUnique({ where: { id: chatId } });
    if (!chat || chat.orgId !== ctx.org.id || chat.createdById !== ctx.user.id) {
        return forbidden('Only the owner of the chat can create sweeps in it.');
    }

    let validation;
    try {
        validation = await validatePlanWithWorker(input);
    } catch (error) {
        return workerFailure(error);
    }
    if (!validation.ok) {
        return badRequest(`The plan is invalid:\n${validation.errors.map((e) => `- ${e}`).join('\n')}`);
    }
    const plan = sweepPlanSchema.parse(validation.plan);

    // Resolve the repositories: the plan's, else the chat's selection, else all accessible repositories.
    const requested = plan.scope.repos.length > 0 ? plan.scope.repos : selectedRepos;
    const repos = await ctx.prisma.repo.findMany({
        where: { orgId: ctx.org.id, ...(requested.length > 0 ? { name: { in: requested } } : {}) },
        select: { name: true },
        orderBy: { name: 'asc' },
    });
    const found = new Set(repos.map((r) => r.name));
    const missing = requested.filter((name) => !found.has(name));
    if (missing.length > 0) {
        return badRequest(`These repositories do not exist or are not accessible: ${missing.join(', ')}`);
    }
    if (repos.length === 0) {
        return badRequest('There are no repositories to sweep.');
    }
    const resolved: SweepPlan = { ...plan, scope: { ...plan.scope, repos: repos.map((r) => r.name) } };
    const planHash = canonicalHash(resolved);

    const existing = await getChatSweep(chatId, ctx);
    if (existing && existing.createdById !== ctx.user.id) {
        return forbidden();
    }
    if (existing) {
        const active = await ctx.prisma.sweepRun.findFirst({ where: { sweepId: existing.id, status: { in: ACTIVE_RUN_STATUSES } } });
        if (active) {
            return conflict('A run of this sweep is in progress. Wait for it to finish (or ask the user to cancel it) before changing the plan.');
        }
    }

    const sweep = existing ?? await ctx.prisma.sweep.create({
        data: { orgId: ctx.org.id, createdById: ctx.user.id, chatId, title: resolved.title },
    });
    const last = await ctx.prisma.sweepPlanVersion.findFirst({ where: { sweepId: sweep.id }, orderBy: { version: 'desc' } });
    const version = (last?.version ?? 0) + 1;

    await ctx.prisma.$transaction([
        ctx.prisma.sweepPlanVersion.create({
            data: { sweepId: sweep.id, version, plan: resolved as unknown as Prisma.InputJsonValue, planHash },
        }),
        ctx.prisma.sweep.update({
            where: { id: sweep.id },
            data: { title: resolved.title, status: SweepStatus.DRAFT },
        }),
    ]);
    await audit(ctx, 'sweep.plan_submitted', sweep.id, `version ${version} (${planHash})`);

    return { sweepId: sweep.id, version, planHash, repoCount: repos.length };
};

/** Confirms a plan version and starts a run. Only callable by the user (not by the agent). */
export const confirmPlan = async ({ sweepId, version, planHash, ctx }: {
    sweepId: string;
    version: number;
    planHash: string;
    ctx: SweepAuthContext;
}) => {
    if (!isSweepEnabled()) {
        return sweepDisabled();
    }
    const loaded = await loadSweep(sweepId, ctx, 'owner');
    if ('statusCode' in loaded) {
        return loaded;
    }
    const planVersion = await ctx.prisma.sweepPlanVersion.findUnique({ where: { sweepId_version: { sweepId, version } } });
    if (!planVersion) {
        return notFound('Plan version not found');
    }
    const latest = await ctx.prisma.sweepPlanVersion.findFirst({ where: { sweepId }, orderBy: { version: 'desc' } });
    if (latest?.version !== version) {
        return conflict(`Plan version ${version} is outdated. The latest version is ${latest?.version}.`);
    }
    if (planVersion.planHash !== planHash) {
        return conflict('The plan changed after it was shown to you. Review the latest version and confirm again.');
    }
    const active = await ctx.prisma.sweepRun.findFirst({ where: { sweepId, status: { in: ACTIVE_RUN_STATUSES } } });
    if (active) {
        return conflict('A run of this sweep is already in progress.');
    }

    const plan = sweepPlanSchema.parse(planVersion.plan);
    const repos = await ctx.prisma.repo.findMany({
        where: { orgId: ctx.org.id, name: { in: plan.scope.repos } },
        select: { id: true },
    });
    if (repos.length === 0) {
        return badRequest('None of the repositories of the plan are accessible.');
    }

    const run = await ctx.prisma.sweepRun.create({
        data: {
            sweepId,
            planVersion: version,
            confirmedPlanHash: planHash,
            confirmedById: ctx.user.id,
            confirmedAt: new Date(),
            repoIds: repos.map((r) => r.id),
        },
    });
    await ctx.prisma.sweep.update({ where: { id: sweepId }, data: { status: SweepStatus.RUNNING } });
    await audit(ctx, 'sweep.plan_confirmed', sweepId, `version ${version} (${planHash}), run ${run.id}`);

    try {
        await startRunWithWorker(run.id);
    } catch (error) {
        await ctx.prisma.sweepRun.update({ where: { id: run.id }, data: { status: SweepRunStatus.FAILED, error: 'The run could not be queued.', finishedAt: new Date() } });
        await ctx.prisma.sweep.update({ where: { id: sweepId }, data: { status: SweepStatus.DRAFT } });
        return workerFailure(error);
    }
    return { runId: run.id };
};

export const acceptRun = async ({ runId, ctx }: { runId: string; ctx: SweepAuthContext }) => {
    const loaded = await loadRun(runId, ctx, 'owner');
    if ('statusCode' in loaded) {
        return loaded;
    }
    const { run } = loaded;
    if (run.status !== SweepRunStatus.SUCCEEDED && run.status !== SweepRunStatus.PARTIAL) {
        return conflict(`Only finished runs can be accepted (the run is ${run.status}).`);
    }
    await ctx.prisma.sweep.update({ where: { id: run.sweepId }, data: { status: SweepStatus.ACCEPTED, acceptedRunId: run.id } });
    await audit(ctx, 'sweep.run_accepted', run.sweepId, `run ${run.id} (${run.status})`);
    return { ok: true };
};

export const cancelRun = async ({ runId, ctx }: { runId: string; ctx: SweepAuthContext }) => {
    const loaded = await loadRun(runId, ctx, 'owner');
    if ('statusCode' in loaded) {
        return loaded;
    }
    if (!ACTIVE_RUN_STATUSES.includes(loaded.run.status)) {
        return conflict(`The run is ${loaded.run.status}.`);
    }
    try {
        await cancelRunWithWorker(runId);
    } catch (error) {
        return workerFailure(error);
    }
    await audit(ctx, 'sweep.run_cancelled', loaded.run.sweepId, `run ${runId}`);
    return { ok: true };
};

export const retryRun = async ({ runId, ctx }: { runId: string; ctx: SweepAuthContext }) => {
    const loaded = await loadRun(runId, ctx, 'owner');
    if ('statusCode' in loaded) {
        return loaded;
    }
    try {
        await retryRunWithWorker(runId);
    } catch (error) {
        return workerFailure(error);
    }
    await ctx.prisma.sweep.update({ where: { id: loaded.run.sweepId }, data: { status: SweepStatus.RUNNING } });
    await audit(ctx, 'sweep.run_retried', loaded.run.sweepId, `run ${runId}`);
    return { ok: true };
};

const parseStats = (stats: unknown): SweepRunStats | null => {
    if (!stats) {
        return null;
    }
    const parsed = sweepRunStatsSchema.safeParse(stats);
    return parsed.success ? parsed.data : null;
};

/** Everything the sweep panel and the report page show. */
export const getSweepView = async (sweepId: string, ctx: SweepAuthContext) => {
    const loaded = await loadSweep(sweepId, ctx, 'viewer');
    if ('statusCode' in loaded) {
        return loaded;
    }
    const { sweep, access } = loaded;
    const versions = await ctx.prisma.sweepPlanVersion.findMany({ where: { sweepId }, orderBy: { version: 'desc' } });
    const runs = await ctx.prisma.sweepRun.findMany({
        where: { sweepId },
        orderBy: { createdAt: 'desc' },
        include: { repos: { orderBy: { repoName: 'asc' } } },
    });
    const accessible = await getAccessibleRepoIds(ctx, [...new Set(runs.flatMap((r) => r.repoIds))]);

    return {
        sweep: {
            id: sweep.id,
            title: sweep.title,
            status: sweep.status,
            chatId: sweep.chatId,
            acceptedRunId: sweep.acceptedRunId,
            createdAt: sweep.createdAt.toISOString(),
        },
        access,
        versions: versions.map((v) => ({
            version: v.version,
            planHash: v.planHash,
            plan: sweepPlanSchema.parse(v.plan),
            createdAt: v.createdAt.toISOString(),
        })),
        runs: runs.map((run) => ({
            id: run.id,
            planVersion: run.planVersion,
            status: run.status,
            error: run.error,
            stats: parseStats(run.stats),
            createdAt: run.createdAt.toISOString(),
            startedAt: run.startedAt?.toISOString() ?? null,
            finishedAt: run.finishedAt?.toISOString() ?? null,
            repos: run.repos.map((repo) => ({
                repoId: repo.repoId,
                // Repositories the viewer cannot access are not named.
                repoName: accessible.has(repo.repoId) ? repo.repoName : null,
                commit: accessible.has(repo.repoId) ? repo.commit : null,
                status: repo.status,
                gapReason: repo.gapReason,
                filesInScope: repo.filesInScope,
                processed: repo.processed,
                skipped: repo.skipped,
                errors: repo.errors,
                countMismatch: repo.countMismatch,
                zeroRecords: repo.zeroRecords,
                records: repo.records,
                outOfScopeCandidates: repo.outOfScopeCandidates,
                unexplainedCandidates: repo.unexplainedCandidates,
                error: accessible.has(repo.repoId) ? repo.error : null,
            })),
        })),
    };
};
export type SweepView = Exclude<Awaited<ReturnType<typeof getSweepView>>, ServiceError>;

/** Stratified random sample of records: up to `perRepo` records per repository. */
export const sampleRecords = async ({ runId, stage, perRepo, ctx }: {
    runId: string;
    stage: string;
    perRepo: number;
    ctx: SweepAuthContext;
}) => {
    const loaded = await loadRun(runId, ctx, 'viewer');
    if ('statusCode' in loaded) {
        return loaded;
    }
    const accessible = [...await getAccessibleRepoIds(ctx, loaded.run.repoIds)];
    if (accessible.length === 0) {
        return [];
    }
    const rows = await ctx.prisma.$queryRaw<{ id: bigint }[]>`
        SELECT id FROM (
            SELECT r."id", row_number() OVER (PARTITION BY r."repoId" ORDER BY md5(r."id"::text || ${runId})) AS n
            FROM "SweepRecord" r
            WHERE r."runId" = ${runId} AND r."stage" = ${stage} AND r."repoId" = ANY(${accessible})
        ) s
        WHERE s.n <= ${perRepo}`;
    const records = await ctx.prisma.sweepRecord.findMany({
        where: { id: { in: rows.map((r) => r.id) } },
        orderBy: [{ repoName: 'asc' }, { path: 'asc' }, { lineStart: 'asc' }],
    });
    return records.map(toRecordView);
};

const toRecordView = (r: {
    id: bigint; stage: string; repoName: string; commit: string; path: string;
    lineStart: number; lineEnd: number; raw: string | null; data: unknown;
}) => ({
    id: r.id.toString(),
    stage: r.stage,
    repo: r.repoName,
    commit: r.commit,
    path: r.path,
    lineStart: r.lineStart,
    lineEnd: r.lineEnd,
    raw: r.raw,
    data: r.data as Record<string, unknown>,
});
export type SweepRecordView = ReturnType<typeof toRecordView>;

export const listRecords = async ({ runId, stage, repo, path, page, pageSize, ctx }: {
    runId: string;
    stage: string;
    repo?: string;
    path?: string;
    page: number;
    pageSize: number;
    ctx: SweepAuthContext;
}) => {
    const loaded = await loadRun(runId, ctx, 'viewer');
    if ('statusCode' in loaded) {
        return loaded;
    }
    const accessible = [...await getAccessibleRepoIds(ctx, loaded.run.repoIds)];
    const where: Prisma.SweepRecordWhereInput = {
        runId, stage, repoId: { in: accessible },
        ...(repo ? { repoName: repo } : {}),
        ...(path ? { path: { contains: path } } : {}),
    };
    const [total, records] = await Promise.all([
        ctx.prisma.sweepRecord.count({ where }),
        ctx.prisma.sweepRecord.findMany({
            where,
            orderBy: [{ repoName: 'asc' }, { path: 'asc' }, { lineStart: 'asc' }],
            skip: (page - 1) * pageSize,
            take: pageSize,
        }),
    ]);
    return { total, records: records.map(toRecordView) };
};

/** Files that were not processed (errors and skips) and the scope check results. */
export const getCoverageDetails = async ({ runId, ctx }: { runId: string; ctx: SweepAuthContext }) => {
    const loaded = await loadRun(runId, ctx, 'viewer');
    if ('statusCode' in loaded) {
        return loaded;
    }
    const accessible = [...await getAccessibleRepoIds(ctx, loaded.run.repoIds)];
    const repos = await ctx.prisma.sweepRunRepo.findMany({ where: { runId }, select: { repoId: true, repoName: true, commit: true } });
    const repoById = new Map(repos.map((r) => [r.repoId, r]));
    const [files, candidates] = await Promise.all([
        ctx.prisma.sweepFile.findMany({
            where: { runId, status: { not: 'PROCESSED' }, repoId: { in: accessible } },
            orderBy: [{ repoId: 'asc' }, { path: 'asc' }],
            take: 5000,
        }),
        ctx.prisma.sweepScopeCandidate.findMany({
            where: { runId, inScope: false, repoId: { in: accessible } },
            orderBy: [{ repoId: 'asc' }, { path: 'asc' }],
            take: 5000,
        }),
    ]);
    // Files processed without any record (only when the stage has no count check).
    const zeroRecordFiles = await ctx.prisma.sweepFile.findMany({
        where: { runId, status: 'PROCESSED', actualCount: 0, repoId: { in: accessible } },
        orderBy: [{ repoId: 'asc' }, { path: 'asc' }],
        take: 5000,
    });
    const repoOf = (repoId: number) => repoById.get(repoId);
    return {
        files: files.map((f) => ({
            repo: repoOf(f.repoId)?.repoName ?? null,
            commit: repoOf(f.repoId)?.commit ?? null,
            stage: f.stage, path: f.path, status: f.status, reason: f.reason, message: f.message,
            expectedCount: f.expectedCount, actualCount: f.actualCount,
        })),
        zeroRecordFiles: zeroRecordFiles.map((f) => ({
            repo: repoOf(f.repoId)?.repoName ?? null,
            commit: repoOf(f.repoId)?.commit ?? null,
            stage: f.stage, path: f.path, expectedCount: f.expectedCount,
        })),
        candidates: candidates.map((c) => ({
            repo: repoOf(c.repoId)?.repoName ?? null,
            commit: repoOf(c.repoId)?.commit ?? null,
            path: c.path, explainedBy: c.explainedBy,
        })),
    };
};

/** Rows of a derive step or the comparison. */
export const getDerivedRows = async ({ runId, name, page, pageSize, ctx }: {
    runId: string;
    name: string;
    page: number;
    pageSize: number;
    ctx: SweepAuthContext;
}) => {
    const loaded = await loadRun(runId, ctx, 'viewer');
    if ('statusCode' in loaded) {
        return loaded;
    }
    // Derived rows may aggregate repositories the viewer cannot access; only owners and
    // viewers with access to every repository of the run see them.
    if (loaded.access !== 'owner') {
        const accessible = await getAccessibleRepoIds(ctx, loaded.run.repoIds);
        if (accessible.size !== loaded.run.repoIds.length) {
            return forbidden('This table aggregates repositories you do not have access to.');
        }
    }
    const stats = parseStats(loaded.run.stats);
    const step = stats?.derived.find((d) => d.name === name);
    if (!step) {
        return notFound(`No derived table named "${name}"`);
    }
    const [total, rows] = await Promise.all([
        ctx.prisma.sweepDerived.count({ where: { runId, name } }),
        ctx.prisma.sweepDerived.findMany({ where: { runId, name }, orderBy: { rowNo: 'asc' }, skip: (page - 1) * pageSize, take: pageSize }),
    ]);
    return { columns: step.columns, error: step.error ?? null, total, rows: rows.map((r) => r.data as Record<string, unknown>) };
};

/** Runs a read-only SQL query against a run (owner only). */
export const queryRun = async ({ runId, sql, maxRows, ctx }: {
    runId: string;
    sql: string;
    maxRows: number;
    ctx: SweepAuthContext;
}): Promise<QueryResult | ServiceError> => {
    const loaded = await loadRun(runId, ctx, 'owner');
    if ('statusCode' in loaded) {
        return loaded;
    }
    if (ACTIVE_RUN_STATUSES.includes(loaded.run.status)) {
        return conflict('The run has not finished yet.');
    }
    try {
        return await queryRunWithWorker(runId, sql, maxRows);
    } catch (error) {
        if (error instanceof WorkerError && error.status < 500) {
            return badRequest(error.message);
        }
        return workerFailure(error);
    }
};

/** Checks the user may download the run's export (owner, or viewer with access to every repository). */
export const checkExportAccess = async (runId: string, ctx: SweepAuthContext) => {
    const loaded = await loadRun(runId, ctx, 'viewer');
    if ('statusCode' in loaded) {
        return loaded;
    }
    if (loaded.access !== 'owner') {
        const accessible = await getAccessibleRepoIds(ctx, loaded.run.repoIds);
        if (accessible.size !== loaded.run.repoIds.length) {
            return forbidden('The export contains repositories you do not have access to.');
        }
    }
    await audit(ctx, 'sweep.run_exported', loaded.run.sweepId, `run ${runId}`);
    return { ok: true as const, sweepTitle: loaded.sweep.title };
};
