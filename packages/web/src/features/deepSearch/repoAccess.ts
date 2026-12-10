import { StatusCodes } from "http-status-codes";
import type { PrismaClient } from "@sourcebot/db";
import { ErrorCode } from "@/lib/errorCodes";
import type { ServiceError } from "@/lib/serviceError";

type RepoClient = { repo: Pick<PrismaClient['repo'], 'findMany' | 'count'> };

export const repoAccessDenied = (): ServiceError => ({
    statusCode: StatusCodes.FORBIDDEN,
    errorCode: ErrorCode.DEEPSEARCH_REPO_ACCESS_DENIED,
    message: 'This conversation draws on repositories you do not have access to.',
});

/**
 * Checks that a viewer other than the owner can access every repository a
 * conversation draws on: content from those repositories appears in answers,
 * tool results and sources. Repositories that no longer exist are ignored.
 *
 * `scoped` must be the viewer's user-scoped client, which hides repositories
 * the viewer cannot access; `unscoped` sees all repositories of the org.
 */
export const findInaccessibleRepoAccess = async (
    { orgId, unscoped, scoped }: { orgId: number, unscoped: RepoClient, scoped: RepoClient },
    { repoIds = [], repoNames = [] }: { repoIds?: number[], repoNames?: string[] },
): Promise<ServiceError | undefined> => {
    const ids = new Set(repoIds);
    const names = [...new Set(repoNames)];
    if (names.length > 0) {
        const byName = await unscoped.repo.findMany({
            where: { orgId, name: { in: names } },
            select: { id: true },
        });
        byName.forEach((repo) => ids.add(repo.id));
    }
    if (ids.size === 0) {
        return undefined;
    }
    const where = { id: { in: [...ids] }, orgId };
    const [existing, accessible] = await Promise.all([
        unscoped.repo.count({ where }),
        scoped.repo.count({ where }),
    ]);
    return accessible < existing ? repoAccessDenied() : undefined;
};
