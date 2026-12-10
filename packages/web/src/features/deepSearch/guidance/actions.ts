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
import { getGlobalGuidance, getStoredGuidance } from "./guidance.server";

const auditService = getAuditService();

export type StoredGuidance = { content: string, updatedAt: Date } | null;

export type DeepSearchGuidanceData = {
    /** Global guidance from the config file (read-only in the UI). */
    global: string | null;
    workspace: StoredGuidance;
    user: StoredGuidance;
    canEditWorkspace: boolean;
};

/** Returns the guidance that applies to the caller's Deep Searches. */
export const getDeepSearchGuidance = async (): Promise<DeepSearchGuidanceData | ServiceError> => sew(() =>
    withAuth(async ({ org, user, role }) => {
        const [global, { workspace, user: personal }] = await Promise.all([
            getGlobalGuidance(),
            getStoredGuidance(org.id, user.id),
        ]);
        return {
            global: global ?? null,
            workspace: workspace ? { content: workspace.content, updatedAt: workspace.updatedAt } : null,
            user: personal ? { content: personal.content, updatedAt: personal.updatedAt } : null,
            canEditWorkspace: role === OrgRole.OWNER,
        };
    }));

const updateSchema = z.object({
    scope: z.enum(['workspace', 'user']),
    content: z.string().max(GUIDANCE_MAX_LENGTH),
});

/**
 * Saves the workspace guidance (owners only) or the caller's personal
 * guidance. Saving empty content removes it.
 */
export const updateDeepSearchGuidance = async (input: z.infer<typeof updateSchema>): Promise<{ success: true } | ServiceError> => sew(() =>
    withAuth(async ({ org, user, role }) => {
        const parsed = updateSchema.safeParse(input);
        if (!parsed.success) {
            return {
                statusCode: StatusCodes.BAD_REQUEST,
                errorCode: ErrorCode.INVALID_REQUEST_BODY,
                message: `Guidance must be at most ${GUIDANCE_MAX_LENGTH} characters.`,
            };
        }
        const { scope, content } = parsed.data;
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

        await __unsafePrisma.$transaction(async (tx) => {
            const existing = await tx.deepSearchGuidance.findMany({ where, select: { id: true } });
            if (!trimmed) {
                await tx.deepSearchGuidance.deleteMany({ where });
                return;
            }
            const [first, ...duplicates] = existing;
            if (duplicates.length > 0) {
                await tx.deepSearchGuidance.deleteMany({ where: { id: { in: duplicates.map((row) => row.id) } } });
            }
            if (first) {
                await tx.deepSearchGuidance.update({ where: { id: first.id }, data: { content } });
            } else {
                await tx.deepSearchGuidance.create({ data: { ...where, content } });
            }
        });

        if (scope === 'workspace') {
            await auditService.createAudit({
                action: 'deepsearch.guidance.updated',
                actor: { id: user.id, type: 'user' },
                target: { id: String(org.id), type: 'org' },
                orgId: org.id,
                metadata: { message: trimmed ? `Workspace guidance updated (${trimmed.length} characters)` : 'Workspace guidance removed' },
            });
        }
        return { success: true } as const;
    }));
