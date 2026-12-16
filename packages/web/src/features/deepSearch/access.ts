import 'server-only';
import { DeepSearchEntitlementWindow, Org, OrgRole, PrismaClient, UserWithAccounts } from "@sourcebot/db";
import { env } from "@sourcebot/shared";
import { StatusCodes } from "http-status-codes";
import { __unsafePrisma } from "@/prisma";
import { ErrorCode } from "@/lib/errorCodes";
import { notAuthenticated, ServiceError } from "@/lib/serviceError";
import { getDeepSearchSettings, DeepSearchPermissions, resolvePermissions } from "./settings";
import { RUNNING_QUESTION_STATES } from "./constants";

export type DeepSearchAccessContext = {
    org: Org;
    user?: UserWithAccounts;
    role: OrgRole;
    prisma: PrismaClient;
};

/** `deep`: run a question in deep mode (long runs, fan_out batches). */
export type DeepSearchOperation = 'read' | 'write' | 'deep';

export const WINDOW_MS: Record<DeepSearchEntitlementWindow, number> = {
    HOUR: 60 * 60 * 1000,
    DAY: 24 * 60 * 60 * 1000,
    WEEK: 7 * 24 * 60 * 60 * 1000,
    MONTH: 30 * 24 * 60 * 60 * 1000,
};

/**
 * Resolves the effective Deep Search permissions of a user: the default
 * permissions of their role, overridden by a per-user override if any.
 */
export const getEffectivePermissions = async (ctx: DeepSearchAccessContext): Promise<DeepSearchPermissions> => {
    const settings = getDeepSearchSettings(ctx.org);
    const base = settings.rolePermissions[ctx.role];
    if (!ctx.user) {
        return { read: false, write: false, deep: false };
    }
    const override = await __unsafePrisma.deepSearchPermissionOverride.findUnique({
        where: { userId: ctx.user.id },
    });
    return resolvePermissions(base, override);
};

export type EntitlementUsage = {
    entitlementId: string;
    name: string;
    limit: number;
    window: DeepSearchEntitlementWindow;
    used: number;
    /** When the oldest counted usage leaves the window. */
    resetsAt?: Date;
};

/** The fields of an entitlement needed to compute usage. */
export type EntitlementLimits = {
    id: string;
    name: string;
    limit: number;
    window: DeepSearchEntitlementWindow;
};

/** The earliest time from which questions count towards an entitlement. */
export const getUsageWindowStart = (window: DeepSearchEntitlementWindow, usageResetAt: Date | null | undefined, now: Date) => {
    const windowStart = new Date(now.getTime() - WINDOW_MS[window]);
    return usageResetAt && usageResetAt > windowStart ? usageResetAt : windowStart;
};

/**
 * Computes usage of an entitlement from the creation times of the user's
 * counted questions (any order; times outside the window are ignored).
 */
export const computeEntitlementUsage = (
    entitlement: EntitlementLimits,
    usageResetAt: Date | null | undefined,
    questionTimes: Date[],
    now: Date,
    weightedEvents: WeightedUsageEvent[] = [],
): EntitlementUsage => {
    const from = getUsageWindowStart(entitlement.window, usageResetAt, now);
    const inWindow = (time: Date) => time >= from && time <= now;
    const counted = [
        ...questionTimes.filter(inWindow).map((time) => ({ time, weight: 1 })),
        ...weightedEvents.filter((event) => inWindow(event.createdAt) && event.weight > 0).map((event) => ({ time: event.createdAt, weight: event.weight })),
    ].sort((a, b) => a.time.getTime() - b.time.getTime());
    const used = counted.reduce((sum, event) => sum + event.weight, 0);
    return {
        entitlementId: entitlement.id,
        name: entitlement.name,
        limit: entitlement.limit,
        window: entitlement.window,
        // Weighted events can make usage fractional; round to avoid float noise.
        used: Math.round(used * 100) / 100,
        resetsAt: counted.length > 0 ? new Date(counted[0].time.getTime() + WINDOW_MS[entitlement.window]) : undefined,
    };
};

/** Usage that is not a question (e.g. a code_finder MCP call), counted with a weight. */
export type WeightedUsageEvent = { createdAt: Date, weight: number };

/** Questions that count towards entitlements: those that never ran because of an error on our side do not. */
export const COUNTED_QUESTION_FILTER = { NOT: { state: 'ERROR' as const, stepCount: 0 } };

/**
 * Returns the entitlement that applies to the user (their assigned one, or the
 * org default) and how much of it they have used. Undefined when no
 * entitlement applies (unlimited).
 */
export const getEntitlementUsage = async (orgId: number, userId: string, now = new Date()): Promise<EntitlementUsage | undefined> => {
    const grant = await __unsafePrisma.deepSearchEntitlementGrant.findUnique({
        where: { userId },
        include: { entitlement: true },
    });
    const entitlement = grant?.entitlement && grant.entitlement.orgId === orgId
        ? grant.entitlement
        : await __unsafePrisma.deepSearchEntitlement.findFirst({ where: { orgId, isDefault: true } });

    if (!entitlement) {
        return undefined;
    }

    const from = getUsageWindowStart(entitlement.window, grant?.usageResetAt, now);
    const [counted, events] = await Promise.all([
        __unsafePrisma.deepSearchQuestion.findMany({
            where: {
                askedById: userId,
                createdAt: { gte: from },
                conversation: { orgId },
                ...COUNTED_QUESTION_FILTER,
            },
            select: { createdAt: true },
        }),
        __unsafePrisma.deepSearchUsageEvent.findMany({
            where: { userId, orgId, createdAt: { gte: from } },
            select: { createdAt: true, weight: true },
        }),
    ]);

    return computeEntitlementUsage(entitlement, grant?.usageResetAt, counted.map((question) => question.createdAt), now, events);
};

/**
 * Single entry point for Deep Search authorization, used by the web app, the
 * REST API, MCP and integrations. Checks, in order:
 * 1. Deep Search is enabled;
 * 2. the caller is authenticated (anonymous access is never allowed);
 * 3. the caller's role / override grants the operation (`deep` also needs `write`);
 * 4. for `write` and `deep`, the caller's entitlement and concurrency limits.
 *
 * Returns a ServiceError when access is denied, otherwise undefined.
 */
export const checkDeepSearchAccess = async (
    ctx: DeepSearchAccessContext,
    operation: DeepSearchOperation,
): Promise<ServiceError | undefined> => {
    const settings = getDeepSearchSettings(ctx.org);
    if (!settings.enabled) {
        return {
            statusCode: StatusCodes.FORBIDDEN,
            errorCode: ErrorCode.DEEPSEARCH_DISABLED,
            message: 'Deep Search is disabled on this instance.',
        };
    }

    if (!ctx.user) {
        return notAuthenticated();
    }

    const permissions = await getEffectivePermissions(ctx);
    if (!permissions[operation]) {
        return {
            statusCode: StatusCodes.FORBIDDEN,
            errorCode: ErrorCode.INSUFFICIENT_PERMISSIONS,
            message: operation === 'read'
                ? 'You do not have permission to view Deep Searches.'
                : operation === 'deep'
                    ? 'You do not have permission to use deep mode.'
                    : 'You do not have permission to run Deep Searches.',
        };
    }

    if (operation === 'read') {
        return undefined;
    }

    const usage = await getEntitlementUsage(ctx.org.id, ctx.user.id);
    if (usage && usage.used >= usage.limit) {
        return {
            statusCode: StatusCodes.TOO_MANY_REQUESTS,
            errorCode: ErrorCode.DEEPSEARCH_ENTITLEMENT_EXCEEDED,
            message: `You have used all ${usage.limit} Deep Searches allowed per ${usage.window.toLowerCase()} by "${usage.name}".${usage.resetsAt ? ` Try again after ${usage.resetsAt.toISOString()}.` : ''}`,
        };
    }

    return checkConcurrentRuns(ctx.user.id);
};

/**
 * Checks that the user has a free concurrent run. Questions that await
 * approval do not count (see RUNNING_QUESTION_STATES).
 */
export const checkConcurrentRuns = async (userId: string, { action = 'start' }: { action?: 'start' | 'continue' } = {}): Promise<ServiceError | undefined> => {
    const running = await __unsafePrisma.deepSearchQuestion.count({
        where: { askedById: userId, state: { in: [...RUNNING_QUESTION_STATES] } },
    });
    if (running >= env.DEEPSEARCH_MAX_CONCURRENT_RUNS_PER_USER) {
        return {
            statusCode: StatusCodes.TOO_MANY_REQUESTS,
            errorCode: ErrorCode.DEEPSEARCH_CONCURRENCY_LIMIT,
            message: action === 'continue'
                ? `You already have ${running} Deep Searches running. Wait for one to finish (or cancel it) before running this batch.`
                : `You already have ${running} Deep Searches running. Wait for one to finish or cancel it.`,
        };
    }
    return undefined;
};
