'use server';

import { OrgRole } from "@sourcebot/db";
import { StatusCodes } from "http-status-codes";
import { z } from "zod";
import { getAuditService } from "@/ee/features/audit/factory";
import { ErrorCode } from "@/lib/errorCodes";
import { ServiceError } from "@/lib/serviceError";
import { sew } from "@/middleware/sew";
import { withAuth } from "@/middleware/withAuth";
import { __unsafePrisma } from "@/prisma";
import { GUIDANCE_MAX_LENGTH } from "./constants";
import { loadAgentContext, type SourceStatus } from "./context.server";
import { getGlobalGuidanceConfig, getStoredGuidance, getStoredSource } from "./guidance.server";
import { formatSource, guidanceSourceSchema, isSourceRefValid, normalizeSourcePath, type GuidanceSource } from "./sources";

const auditService = getAuditService();

export type StoredGuidance = {
    content: string;
    /** The repository the guidance and skills are also loaded from. */
    source?: GuidanceSource;
    updatedAt: Date;
} | null;

export type DeepSearchGuidanceData = {
    /** Global guidance from the config file (read-only in the UI). */
    global: string | null;
    /** The global guidance repository from the config file. */
    globalSource?: GuidanceSource;
    workspace: StoredGuidance;
    user: StoredGuidance;
    /** What was loaded from the guidance repository of each level, for the caller. */
    sources: SourceStatus[];
    canEditWorkspace: boolean;
};

const toStoredGuidance = (row: Awaited<ReturnType<typeof getStoredGuidance>>['workspace']): StoredGuidance => {
    if (!row) {
        return null;
    }
    const source = getStoredSource(row);
    return { content: row.content, updatedAt: row.updatedAt, ...(source ? { source } : {}) };
};

/** Returns the guidance that applies to the caller's Deep Searches. */
export const getDeepSearchGuidance = async (): Promise<DeepSearchGuidanceData | ServiceError> => sew(() =>
    withAuth(async ({ org, user, role, prisma }) => {
        const [global, { workspace, user: personal }, context] = await Promise.all([
            getGlobalGuidanceConfig(),
            getStoredGuidance(org.id, user.id),
            loadAgentContext({ prisma, orgId: org.id, userId: user.id }),
        ]);
        return {
            global: global.guidance ?? null,
            ...(global.source ? { globalSource: global.source } : {}),
            workspace: toStoredGuidance(workspace),
            user: toStoredGuidance(personal),
            sources: context.sources,
            canEditWorkspace: role === OrgRole.OWNER,
        };
    }));

const updateSchema = z.object({
    scope: z.enum(['workspace', 'user']),
    content: z.string().max(GUIDANCE_MAX_LENGTH),
    /** The repository to load guidance and skills from (null or absent: none). */
    source: guidanceSourceSchema.nullish(),
});

/**
 * Saves the workspace guidance (owners only) or the caller's personal
 * guidance: its text and the repository to load guidance and skills from.
 * Saving neither removes it.
 */
export const updateDeepSearchGuidance = async (input: z.infer<typeof updateSchema>): Promise<{ success: true } | ServiceError> => sew(() =>
    withAuth(async ({ org, user, role, prisma }) => {
        const parsed = updateSchema.safeParse(input);
        if (!parsed.success) {
            return {
                statusCode: StatusCodes.BAD_REQUEST,
                errorCode: ErrorCode.INVALID_REQUEST_BODY,
                message: parsed.error.issues.some((issue) => issue.path[0] === 'source')
                    ? `Invalid repository: ${parsed.error.issues.map((issue) => issue.message).join(' ')}`
                    : `Guidance must be at most ${GUIDANCE_MAX_LENGTH} characters.`,
            };
        }
        const { scope, content } = parsed.data;
        const invalidSource = (message: string): ServiceError => ({
            statusCode: StatusCodes.BAD_REQUEST,
            errorCode: ErrorCode.INVALID_REQUEST_BODY,
            message,
        });
        let source: GuidanceSource | undefined;
        if (parsed.data.source) {
            const path = normalizeSourcePath(parsed.data.source.path);
            if (path === undefined) {
                return invalidSource(`"${parsed.data.source.path}" is not a directory of the repository.`);
            }
            const ref = parsed.data.source.ref || undefined;
            if (ref && !isSourceRefValid(ref)) {
                return invalidSource(`"${ref}" is not a valid branch, tag or commit.`);
            }
            // The caller's client: they can only choose repositories they can see.
            const repo = await prisma.repo.findFirst({ where: { name: parsed.data.source.repo, orgId: org.id }, select: { name: true } });
            if (!repo) {
                return invalidSource(`The repository "${parsed.data.source.repo}" was not found.`);
            }
            source = { repo: repo.name, ...(path ? { path } : {}), ...(ref ? { ref } : {}) };
        }
        if (scope === 'workspace' && role !== OrgRole.OWNER) {
            return {
                statusCode: StatusCodes.FORBIDDEN,
                errorCode: ErrorCode.INSUFFICIENT_PERMISSIONS,
                message: 'Only owners can change the workspace guidance.',
            };
        }

        const where = scope === 'workspace'
            ? { orgId: org.id, scope: 'WORKSPACE' as const }
            : { orgId: org.id, scope: 'USER' as const, userId: user.id };
        const trimmed = content.trim();
        const data = {
            content,
            sourceRepo: source?.repo ?? null,
            sourcePath: source?.path ?? null,
            sourceRef: source?.ref ?? null,
        };

        await __unsafePrisma.$transaction(async (tx) => {
            const existing = await tx.deepSearchGuidance.findMany({ where, select: { id: true } });
            if (!trimmed && !source) {
                await tx.deepSearchGuidance.deleteMany({ where });
                return;
            }
            const [first, ...duplicates] = existing;
            if (duplicates.length > 0) {
                await tx.deepSearchGuidance.deleteMany({ where: { id: { in: duplicates.map((row) => row.id) } } });
            }
            if (first) {
                await tx.deepSearchGuidance.update({ where: { id: first.id }, data });
            } else {
                await tx.deepSearchGuidance.create({ data: { ...where, ...data } });
            }
        });

        if (scope === 'workspace') {
            await auditService.createAudit({
                action: 'deepsearch.guidance.updated',
                actor: { id: user.id, type: 'user' },
                target: { id: String(org.id), type: 'org' },
                orgId: org.id,
                metadata: {
                    message: trimmed || source
                        ? `Workspace guidance updated (${trimmed.length} characters${source ? `, repository ${formatSource(source)}` : ''})`
                        : 'Workspace guidance removed',
                },
            });
        }
        return { success: true } as const;
    }));
