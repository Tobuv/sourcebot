'use server';

import { Prisma } from "@sourcebot/db";
import { StatusCodes } from "http-status-codes";
import type { SearchScope } from "@/features/deepSearch/message/types";
import { ErrorCode } from "@/lib/errorCodes";
import { ServiceError } from "@/lib/serviceError";
import { sew } from "@/middleware/sew";
import { withAuth } from "@/middleware/withAuth";
import { defaultScopesSchema, resolveDefaultScopes } from "./defaultScopes";
import { MAX_SCOPE_GROUPS, saveScopeGroupSchema, scopeGroupNameSchema, type SaveScopeGroupRequest, type ScopeGroup } from "./scopeGroups";
import { loadScopeTargets } from "./scopeTargets.server";

const invalidRequest = (message: string): ServiceError => ({
    statusCode: StatusCodes.BAD_REQUEST,
    errorCode: ErrorCode.INVALID_REQUEST_BODY,
    message,
});

const nameTaken = (name: string): ServiceError => ({
    statusCode: StatusCodes.CONFLICT,
    errorCode: ErrorCode.INVALID_REQUEST_BODY,
    message: `A repository group named "${name}" already exists.`,
});

const notFound = (): ServiceError => ({
    statusCode: StatusCodes.NOT_FOUND,
    errorCode: ErrorCode.NOT_FOUND,
    message: 'This repository group no longer exists.',
});

const isUniqueViolation = (error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

/** Returns the caller's repository groups by name, without the scopes they can no longer see. */
export const getDeepSearchScopeGroups = async (): Promise<ScopeGroup[] | ServiceError> => sew(() =>
    withAuth(async ({ org, user, prisma }) => {
        const rows = await prisma.deepSearchScopeGroup.findMany({
            where: { orgId: org.id, userId: user.id },
            orderBy: { name: 'asc' },
            select: { id: true, name: true, scopes: true },
        });
        const stored = rows.map((row) => defaultScopesSchema.safeParse(row.scopes).data ?? []);
        const targets = await loadScopeTargets(prisma, org.id, stored.flat());
        return rows.map(({ id, name }, index) => {
            const { scopes, missing } = resolveDefaultScopes(stored[index], targets);
            return { id, name, scopes, missingCount: missing.length };
        });
    }));

/** Saves the scopes as a repository group of the caller. */
export const saveDeepSearchScopeGroup = async (request: SaveScopeGroupRequest): Promise<{ id: string } | ServiceError> => sew(() =>
    withAuth(async ({ org, user, prisma }) => {
        const parsed = saveScopeGroupSchema.safeParse(request);
        if (!parsed.success) {
            return invalidRequest(parsed.error.issues[0]?.message ?? 'Invalid repository group.');
        }
        const { name, overwrite } = parsed.data;
        // A selection remembered by the browser can contain repositories that are gone.
        const { scopes }: { scopes: SearchScope[] } = resolveDefaultScopes(parsed.data.scopes, await loadScopeTargets(prisma, org.id, parsed.data.scopes));
        if (scopes.length === 0) {
            return invalidRequest('None of the selected repositories exist anymore.');
        }

        const key = { orgId: org.id, userId: user.id, name };
        if (overwrite) {
            return prisma.deepSearchScopeGroup.upsert({
                where: { orgId_userId_name: key },
                create: { ...key, scopes },
                update: { scopes },
                select: { id: true },
            });
        }
        if (await prisma.deepSearchScopeGroup.count({ where: { orgId: org.id, userId: user.id } }) >= MAX_SCOPE_GROUPS) {
            return invalidRequest(`You can save at most ${MAX_SCOPE_GROUPS} repository groups.`);
        }
        try {
            return await prisma.deepSearchScopeGroup.create({ data: { ...key, scopes }, select: { id: true } });
        } catch (error) {
            if (isUniqueViolation(error)) {
                return nameTaken(name);
            }
            throw error;
        }
    }));

export const renameDeepSearchScopeGroup = async (id: string, name: string): Promise<{ success: true } | ServiceError> => sew(() =>
    withAuth(async ({ org, user, prisma }) => {
        const parsed = scopeGroupNameSchema.safeParse(name);
        if (!parsed.success) {
            return invalidRequest(parsed.error.issues[0]?.message ?? 'Invalid name.');
        }
        try {
            const { count } = await prisma.deepSearchScopeGroup.updateMany({
                where: { id: String(id), orgId: org.id, userId: user.id },
                data: { name: parsed.data },
            });
            return count > 0 ? { success: true as const } : notFound();
        } catch (error) {
            if (isUniqueViolation(error)) {
                return nameTaken(parsed.data);
            }
            throw error;
        }
    }));

export const deleteDeepSearchScopeGroup = async (id: string): Promise<{ success: true } | ServiceError> => sew(() =>
    withAuth(async ({ org, user, prisma }) => {
        // Deleting a group that is already gone is fine.
        await prisma.deepSearchScopeGroup.deleteMany({ where: { id: String(id), orgId: org.id, userId: user.id } });
        return { success: true as const };
    }));
