'use server';

import { Prisma } from "@sourcebot/db";
import { StatusCodes } from "http-status-codes";
import type { SearchScope } from "@/features/deepSearch/message/types";
import { ErrorCode } from "@/lib/errorCodes";
import { ServiceError } from "@/lib/serviceError";
import { sew } from "@/middleware/sew";
import { withAuth } from "@/middleware/withAuth";
import { defaultScopesSchema, resolveDefaultScopes } from "./defaultScopes";
import { loadScopeTargets } from "./scopeTargets.server";

/**
 * Returns the caller's default Deep Search scopes, without the repositories
 * and search contexts that were deleted or are no longer visible to them.
 */
export const getDeepSearchDefaultScopes = async (): Promise<SearchScope[] | ServiceError> => sew(() =>
    withAuth(async ({ org, user, prisma }) => {
        const row = await prisma.user.findUnique({
            where: { id: user.id },
            select: { deepSearchDefaultScopes: true },
        });
        const parsed = defaultScopesSchema.safeParse(row?.deepSearchDefaultScopes ?? []);
        if (!parsed.success || parsed.data.length === 0) {
            return [];
        }
        return resolveDefaultScopes(parsed.data, await loadScopeTargets(prisma, org.id, parsed.data)).scopes;
    }));

/** Sets the caller's default Deep Search scopes. An empty list means all repositories. */
export const updateDeepSearchDefaultScopes = async (scopes: SearchScope[]): Promise<{ scopes: SearchScope[] } | ServiceError> => sew(() =>
    withAuth(async ({ org, user, prisma }) => {
        const parsed = defaultScopesSchema.safeParse(scopes);
        if (!parsed.success) {
            return {
                statusCode: StatusCodes.BAD_REQUEST,
                errorCode: ErrorCode.INVALID_REQUEST_BODY,
                message: parsed.error.issues[0]?.message ?? 'Invalid search scopes.',
            };
        }
        const { scopes: resolved, missing } = resolveDefaultScopes(parsed.data, await loadScopeTargets(prisma, org.id, parsed.data));
        if (missing.length > 0) {
            return {
                statusCode: StatusCodes.BAD_REQUEST,
                errorCode: ErrorCode.INVALID_REQUEST_BODY,
                message: `Unknown repositories or search contexts: ${missing.map((scope) => scope.value).join(', ')}`,
            };
        }
        await prisma.user.update({
            where: { id: user.id },
            data: { deepSearchDefaultScopes: resolved.length > 0 ? resolved : Prisma.DbNull },
        });
        return { scopes: resolved };
    }));
