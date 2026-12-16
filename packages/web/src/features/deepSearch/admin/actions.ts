'use server';

import { DeepSearchEntitlementWindow, OrgRole, Prisma } from "@sourcebot/db";
import { createLogger } from "@sourcebot/shared";
import { StatusCodes } from "http-status-codes";
import { z } from "zod";
import { getAuditService } from "@/ee/features/audit/factory";
import { ErrorCode } from "@/lib/errorCodes";
import { ServiceError } from "@/lib/serviceError";
import { getOrgMetadata } from "@/lib/utils";
import { sew } from "@/middleware/sew";
import { withAuth } from "@/middleware/withAuth";
import { withMinimumOrgRole } from "@/middleware/withMinimumOrgRole";
import { __unsafePrisma } from "@/prisma";
import { computeEntitlementUsage, COUNTED_QUESTION_FILTER, EntitlementUsage, WINDOW_MS } from "../access";
import { DeepSearchPermissions, DeepSearchSettings, getDeepSearchSettings, resolvePermissions } from "../settings";
import { SOURCEBOT_GUEST_USER_ID } from "@/lib/constants";
import { getConfiguredLanguageModels } from "@/features/llm/models.server";
import { getOrgCustomModelPricing } from "@/features/llm/customModels/customModels.server";
import type { ModelPricing } from "../cost";
import { getLanguageModelKey } from "@/features/llm/types";
import { aggregateUsage, DeepSearchUsage, resolveTimeZone, USAGE_PERIODS, UsagePeriod } from "./usage";

const logger = createLogger('deepsearch-admin');
const auditService = getAuditService();

/** How far back the usage statistics on the settings page go. */
const STATS_WINDOW_MS = WINDOW_MS.MONTH;

export type AdminEntitlement = {
    id: string;
    name: string;
    limit: number;
    window: DeepSearchEntitlementWindow;
    isDefault: boolean;
    /** Members explicitly assigned to this entitlement. */
    assignedCount: number;
};

export type AdminMember = {
    userId: string;
    name: string | null;
    email: string | null;
    image: string | null;
    role: OrgRole;
    /** Per-user override; null means the role default applies. */
    override: { canRead: boolean | null, canWrite: boolean | null, canDeep: boolean | null } | null;
    /** The default permissions of the member's role. */
    roleDefault: DeepSearchPermissions;
    effective: DeepSearchPermissions;
    /** The explicitly assigned entitlement; null means the org default applies. */
    assignedEntitlementId: string | null;
    /** Usage of the entitlement that applies; undefined when unlimited. */
    usage?: EntitlementUsage;
    usageResetAt: Date | null;
    /** Questions asked and tokens used in the last 30 days. */
    recentQuestions: number;
    recentTokens: number;
};

export type DeepSearchAdminData = {
    settings: Pick<DeepSearchSettings, 'enabled' | 'sharingEnabled' | 'rolePermissions'>;
    entitlements: AdminEntitlement[];
    members: AdminMember[];
};

/** Records an audit event for an admin change. */
const audit = async (ctx: { orgId: number, userId: string }, action: string, target: { id: string, type: 'org' | 'user' | 'deepsearch_entitlement' }, message?: string) => {
    await auditService.createAudit({
        action,
        actor: { id: ctx.userId, type: 'user' },
        target,
        orgId: ctx.orgId,
        metadata: message ? { message } : undefined,
    }).catch((error) => logger.warn(`Failed to write audit event ${action}`, error));
};

const badRequest = (message: string): ServiceError => ({
    statusCode: StatusCodes.BAD_REQUEST,
    errorCode: ErrorCode.INVALID_REQUEST_BODY,
    message,
});

const notFound = (message: string): ServiceError => ({
    statusCode: StatusCodes.NOT_FOUND,
    errorCode: ErrorCode.NOT_FOUND,
    message,
});

export const getDeepSearchAdminData = async (): Promise<DeepSearchAdminData | ServiceError> => sew(() =>
    withAuth(async ({ org, role }) => withMinimumOrgRole(role, OrgRole.OWNER, async () => {
        const orgId = org.id;
        const settings = getDeepSearchSettings(org);
        const now = new Date();

        const [entitlements, memberships, overrides, grants, questions, usageEvents] = await Promise.all([
            __unsafePrisma.deepSearchEntitlement.findMany({
                where: { orgId },
                include: { _count: { select: { grants: true } } },
                orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
            }),
            __unsafePrisma.userToOrg.findMany({
                // The guest user stands in for anonymous visitors, who can never use Deep Search.
                where: { orgId, userId: { not: SOURCEBOT_GUEST_USER_ID } },
                include: { user: { select: { id: true, name: true, email: true, image: true } } },
                orderBy: { joinedAt: 'asc' },
            }),
            __unsafePrisma.deepSearchPermissionOverride.findMany({ where: { user: { orgs: { some: { orgId } } } } }),
            __unsafePrisma.deepSearchEntitlementGrant.findMany({ where: { user: { orgs: { some: { orgId } } } } }),
            __unsafePrisma.deepSearchQuestion.findMany({
                where: {
                    askedById: { not: null },
                    createdAt: { gte: new Date(now.getTime() - STATS_WINDOW_MS) },
                    conversation: { orgId },
                    ...COUNTED_QUESTION_FILTER,
                },
                select: { askedById: true, createdAt: true, inputTokens: true, outputTokens: true },
            }),
            __unsafePrisma.deepSearchUsageEvent.findMany({
                where: { orgId, createdAt: { gte: new Date(now.getTime() - STATS_WINDOW_MS) } },
                select: { userId: true, createdAt: true, weight: true, inputTokens: true, outputTokens: true },
            }),
        ]);

        const overrideByUser = new Map(overrides.map((override) => [override.userId, override]));
        const grantByUser = new Map(grants.map((grant) => [grant.userId, grant]));
        const entitlementById = new Map(entitlements.map((entitlement) => [entitlement.id, entitlement]));
        const defaultEntitlement = entitlements.find((entitlement) => entitlement.isDefault);
        const questionsByUser = new Map<string, typeof questions>();
        for (const question of questions) {
            const list = questionsByUser.get(question.askedById!) ?? [];
            list.push(question);
            questionsByUser.set(question.askedById!, list);
        }
        const eventsByUser = new Map<string, typeof usageEvents>();
        for (const event of usageEvents) {
            const list = eventsByUser.get(event.userId) ?? [];
            list.push(event);
            eventsByUser.set(event.userId, list);
        }

        const members: AdminMember[] = memberships.map(({ user, role }) => {
            const override = overrideByUser.get(user.id);
            const grant = grantByUser.get(user.id);
            const assigned = grant?.entitlementId ? entitlementById.get(grant.entitlementId) : undefined;
            const applied = assigned ?? defaultEntitlement;
            const userQuestions = questionsByUser.get(user.id) ?? [];
            const userEvents = eventsByUser.get(user.id) ?? [];
            const base = settings.rolePermissions[role];
            return {
                userId: user.id,
                name: user.name,
                email: user.email,
                image: user.image,
                role,
                override: override ? { canRead: override.canRead, canWrite: override.canWrite, canDeep: override.canDeep } : null,
                roleDefault: base,
                effective: resolvePermissions(base, override),
                assignedEntitlementId: assigned?.id ?? null,
                usage: applied
                    ? computeEntitlementUsage(applied, grant?.usageResetAt, userQuestions.map((question) => question.createdAt), now, userEvents)
                    : undefined,
                usageResetAt: grant?.usageResetAt ?? null,
                recentQuestions: userQuestions.length,
                recentTokens: [...userQuestions, ...userEvents].reduce((sum, item) => sum + item.inputTokens + item.outputTokens, 0),
            };
        });

        return {
            settings: {
                enabled: settings.enabled,
                sharingEnabled: settings.sharingEnabled,
                rolePermissions: settings.rolePermissions,
            },
            entitlements: entitlements.map(({ _count, ...entitlement }) => ({
                id: entitlement.id,
                name: entitlement.name,
                limit: entitlement.limit,
                window: entitlement.window,
                isDefault: entitlement.isDefault,
                assignedCount: _count.grants,
            })),
            members,
        };
    })));

const permissionsSchema = z.object({ read: z.boolean(), write: z.boolean(), deep: z.boolean().optional() });
const settingsUpdateSchema = z.object({
    enabled: z.boolean().optional(),
    sharingEnabled: z.boolean().optional(),
    rolePermissions: z.object({
        OWNER: permissionsSchema,
        MEMBER: permissionsSchema,
        GUEST: permissionsSchema,
    }).partial().optional(),
});

export const updateDeepSearchSettings = async (update: z.infer<typeof settingsUpdateSchema>) => sew(() =>
    withAuth(async ({ org, user, role }) => withMinimumOrgRole(role, OrgRole.OWNER, async () => {
        const ctx = { orgId: org.id, userId: user.id };
        const parsed = settingsUpdateSchema.safeParse(update);
        if (!parsed.success) {
            return badRequest(parsed.error.message);
        }
        const metadata = getOrgMetadata(org) ?? {};
        const current = metadata.deepSearch ?? {};
        const { rolePermissions, ...flags } = parsed.data;
        const next = {
            ...current,
            ...flags,
            ...(rolePermissions ? { rolePermissions: { ...current.rolePermissions, ...rolePermissions } } : {}),
        };
        // Write permission without read permission is meaningless; reading is needed to see one's own results.
        for (const permissions of Object.values(next.rolePermissions ?? {})) {
            if (permissions.write && !permissions.read) {
                return badRequest('A role that can run Deep Searches must also be able to view them.');
            }
            if (permissions.deep && !permissions.write) {
                return badRequest('A role that can use deep mode must also be able to run Deep Searches.');
            }
        }

        await __unsafePrisma.org.update({
            where: { id: ctx.orgId },
            data: { metadata: { ...metadata, deepSearch: next } },
        });
        await audit(ctx, 'deepsearch.settings.updated', { id: String(ctx.orgId), type: 'org' }, JSON.stringify(parsed.data));
        return { success: true } as const;
    })));

const overrideSchema = z.object({
    userId: z.string().min(1),
    canRead: z.boolean().nullable(),
    canWrite: z.boolean().nullable(),
    canDeep: z.boolean().nullable().optional(),
});

/** Sets a per-user permission override. Null values fall back to the role default; both null removes the override. */
export const setDeepSearchPermissionOverride = async (input: z.infer<typeof overrideSchema>) => sew(() =>
    withAuth(async ({ org, user, role }) => withMinimumOrgRole(role, OrgRole.OWNER, async () => {
        const ctx = { orgId: org.id, userId: user.id };
        const parsed = overrideSchema.safeParse(input);
        if (!parsed.success) {
            return badRequest(parsed.error.message);
        }
        const { userId, canRead, canWrite } = parsed.data;
        const canDeep = parsed.data.canDeep ?? null;
        if (canWrite === true && canRead === false) {
            return badRequest('A user who can run Deep Searches must also be able to view them.');
        }
        if (canDeep === true && canWrite === false) {
            return badRequest('A user who can use deep mode must also be able to run Deep Searches.');
        }
        const membership = await __unsafePrisma.userToOrg.findUnique({ where: { orgId_userId: { orgId: ctx.orgId, userId } } });
        if (!membership || userId === SOURCEBOT_GUEST_USER_ID) {
            return notFound('This user is not a member of the organization.');
        }

        if (canRead === null && canWrite === null && canDeep === null) {
            await __unsafePrisma.deepSearchPermissionOverride.deleteMany({ where: { userId } });
        } else {
            await __unsafePrisma.deepSearchPermissionOverride.upsert({
                where: { userId },
                create: { userId, canRead, canWrite, canDeep },
                update: { canRead, canWrite, canDeep },
            });
        }
        await audit(ctx, 'deepsearch.permission.updated', { id: userId, type: 'user' }, JSON.stringify({ canRead, canWrite, canDeep }));
        return { success: true } as const;
    })));

const entitlementSchema = z.object({
    name: z.string().trim().min(1).max(64),
    limit: z.number().int().min(1).max(1_000_000),
    window: z.nativeEnum(DeepSearchEntitlementWindow),
    isDefault: z.boolean(),
});

const isUniqueViolation = (error: unknown) =>
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

export const createDeepSearchEntitlement = async (input: z.infer<typeof entitlementSchema>) => sew(() =>
    withAuth(async ({ org, user, role }) => withMinimumOrgRole(role, OrgRole.OWNER, async () => {
        const ctx = { orgId: org.id, userId: user.id };
        const parsed = entitlementSchema.safeParse(input);
        if (!parsed.success) {
            return badRequest(parsed.error.message);
        }
        try {
            const entitlement = await __unsafePrisma.$transaction(async (tx) => {
                if (parsed.data.isDefault) {
                    await tx.deepSearchEntitlement.updateMany({ where: { orgId: ctx.orgId }, data: { isDefault: false } });
                }
                return tx.deepSearchEntitlement.create({ data: { ...parsed.data, orgId: ctx.orgId } });
            });
            await audit(ctx, 'deepsearch.entitlement.created', { id: entitlement.id, type: 'deepsearch_entitlement' }, JSON.stringify(parsed.data));
            return { id: entitlement.id };
        } catch (error) {
            if (isUniqueViolation(error)) {
                return badRequest(`An entitlement named "${parsed.data.name}" already exists.`);
            }
            throw error;
        }
    })));

export const updateDeepSearchEntitlement = async (id: string, input: z.infer<typeof entitlementSchema>) => sew(() =>
    withAuth(async ({ org, user, role }) => withMinimumOrgRole(role, OrgRole.OWNER, async () => {
        const ctx = { orgId: org.id, userId: user.id };
        const parsed = entitlementSchema.safeParse(input);
        if (!parsed.success) {
            return badRequest(parsed.error.message);
        }
        const existing = await __unsafePrisma.deepSearchEntitlement.findFirst({ where: { id, orgId: ctx.orgId } });
        if (!existing) {
            return notFound('Entitlement not found.');
        }
        try {
            await __unsafePrisma.$transaction(async (tx) => {
                if (parsed.data.isDefault && !existing.isDefault) {
                    await tx.deepSearchEntitlement.updateMany({ where: { orgId: ctx.orgId }, data: { isDefault: false } });
                }
                await tx.deepSearchEntitlement.update({ where: { id }, data: parsed.data });
            });
        } catch (error) {
            if (isUniqueViolation(error)) {
                return badRequest(`An entitlement named "${parsed.data.name}" already exists.`);
            }
            throw error;
        }
        await audit(ctx, 'deepsearch.entitlement.updated', { id, type: 'deepsearch_entitlement' }, JSON.stringify(parsed.data));
        return { success: true } as const;
    })));

/** Deletes an entitlement. Members assigned to it fall back to the default entitlement. */
export const deleteDeepSearchEntitlement = async (id: string) => sew(() =>
    withAuth(async ({ org, user, role }) => withMinimumOrgRole(role, OrgRole.OWNER, async () => {
        const ctx = { orgId: org.id, userId: user.id };
        const { count } = await __unsafePrisma.deepSearchEntitlement.deleteMany({ where: { id, orgId: ctx.orgId } });
        if (count === 0) {
            return notFound('Entitlement not found.');
        }
        await audit(ctx, 'deepsearch.entitlement.deleted', { id, type: 'deepsearch_entitlement' });
        return { success: true } as const;
    })));

/** Assigns an entitlement to a member; null makes the default entitlement apply. */
export const assignDeepSearchEntitlement = async (userId: string, entitlementId: string | null) => sew(() =>
    withAuth(async ({ org, user, role }) => withMinimumOrgRole(role, OrgRole.OWNER, async () => {
        const ctx = { orgId: org.id, userId: user.id };
        const membership = await __unsafePrisma.userToOrg.findUnique({ where: { orgId_userId: { orgId: ctx.orgId, userId } } });
        if (!membership || userId === SOURCEBOT_GUEST_USER_ID) {
            return notFound('This user is not a member of the organization.');
        }
        if (entitlementId) {
            const entitlement = await __unsafePrisma.deepSearchEntitlement.findFirst({ where: { id: entitlementId, orgId: ctx.orgId } });
            if (!entitlement) {
                return notFound('Entitlement not found.');
            }
        }
        await __unsafePrisma.deepSearchEntitlementGrant.upsert({
            where: { userId },
            create: { userId, entitlementId },
            update: { entitlementId },
        });
        await audit(ctx, 'deepsearch.entitlement.assigned', { id: userId, type: 'user' }, entitlementId ?? 'default');
        return { success: true } as const;
    })));

/** Resets a member's usage: questions asked before now no longer count. */
export const resetDeepSearchUsage = async (userId: string) => sew(() =>
    withAuth(async ({ org, user, role }) => withMinimumOrgRole(role, OrgRole.OWNER, async () => {
        const ctx = { orgId: org.id, userId: user.id };
        const membership = await __unsafePrisma.userToOrg.findUnique({ where: { orgId_userId: { orgId: ctx.orgId, userId } } });
        if (!membership || userId === SOURCEBOT_GUEST_USER_ID) {
            return notFound('This user is not a member of the organization.');
        }
        const now = new Date();
        await __unsafePrisma.deepSearchEntitlementGrant.upsert({
            where: { userId },
            create: { userId, usageResetAt: now },
            update: { usageResetAt: now },
        });
        await audit(ctx, 'deepsearch.usage.reset', { id: userId, type: 'user' });
        return { success: true } as const;
    })));


export type DeepSearchUsageReport = Omit<DeepSearchUsage, 'byModel' | 'byUser'> & {
    days: UsagePeriod;
    byModel: (DeepSearchUsage['byModel'][number] & { label: string })[];
    /** The heaviest users, most questions first. */
    byUser: (DeepSearchUsage['byUser'][number] & { name: string | null, email: string | null, image: string | null })[];
};

const TOP_USER_COUNT = 10;

/**
 * Returns Deep Search usage analytics of the organization over the last
 * `days` days, with days bucketed in the given (viewer's) time zone.
 */
export const getDeepSearchUsage = async ({ days, timeZone }: { days: number, timeZone?: string }): Promise<DeepSearchUsageReport | ServiceError> => sew(() =>
    withAuth(async ({ org, role }) => withMinimumOrgRole(role, OrgRole.OWNER, async () => {
        if (!(USAGE_PERIODS as readonly number[]).includes(days)) {
            return badRequest(`The period must be one of ${USAGE_PERIODS.join(', ')} days.`);
        }
        const now = new Date();
        // One extra day covers time zones ahead of UTC; days outside the period are dropped when aggregating.
        const since = new Date(now.getTime() - (days + 1) * 24 * 60 * 60 * 1000);
        const [questions, events, models, orgCustomModels] = await Promise.all([
            __unsafePrisma.deepSearchQuestion.findMany({
                where: { conversation: { orgId: org.id }, createdAt: { gte: since } },
                select: {
                    state: true, source: true, modelKey: true, askedById: true,
                    inputTokens: true, cachedInputTokens: true, outputTokens: true, usageByModel: true, stepCount: true,
                    createdAt: true, startedAt: true, finishedAt: true,
                },
            }),
            __unsafePrisma.deepSearchUsageEvent.findMany({
                where: { orgId: org.id, createdAt: { gte: since } },
                select: {
                    userId: true, source: true, modelKey: true,
                    inputTokens: true, cachedInputTokens: true, outputTokens: true, createdAt: true,
                },
            }),
            getConfiguredLanguageModels().catch(() => []),
            getOrgCustomModelPricing(org.id),
        ]);
        // Prices and names of the models that were used: the config file and
        // the custom models of the whole organization, including members'
        // personal models (the viewer cannot otherwise see those).
        const pricing: Record<string, ModelPricing | undefined> = {};
        const modelLabels = new Map<string, string>();
        for (const model of orgCustomModels) {
            if (!modelLabels.has(model.key)) {
                modelLabels.set(model.key, model.label);
                pricing[model.key] = model.pricing;
            }
        }
        for (const model of models) {
            const key = getLanguageModelKey(model);
            modelLabels.set(key, model.displayName ?? model.model);
            pricing[key] = model.pricing ?? pricing[key];
        }
        const usage = aggregateUsage(questions, { days, now, timeZone: resolveTimeZone(timeZone), events, pricing });

        const topUsers = usage.byUser.slice(0, TOP_USER_COUNT);
        const users = await __unsafePrisma.user.findMany({
            where: { id: { in: topUsers.map((item) => item.userId) } },
            select: { id: true, name: true, email: true, image: true },
        });

        return {
            ...usage,
            days: days as UsagePeriod,
            byModel: usage.byModel.map((item) => ({ ...item, label: modelLabels.get(item.key) ?? item.key })),
            byUser: topUsers.map((item) => {
                const user = users.find((user) => user.id === item.userId);
                return { ...item, name: user?.name ?? null, email: user?.email ?? null, image: user?.image ?? null };
            }),
        };
    })));
