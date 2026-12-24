import 'server-only';

import type { SearchScope } from "@/features/deepSearch/message/types";
import type { withAuth } from "@/middleware/withAuth";

/** A Prisma client that only returns the repositories the user can see. */
export type ScopedPrisma = Parameters<Parameters<typeof withAuth>[0]>[0]['prisma'];

/** Loads the repositories and search contexts of the scopes that the user can currently see. */
export const loadScopeTargets = async (prisma: ScopedPrisma, orgId: number, scopes: SearchScope[]) => {
    const repoNames = [...new Set(scopes.filter((scope) => scope.type === 'repo').map((scope) => scope.value))];
    const contextNames = [...new Set(scopes.filter((scope) => scope.type === 'reposet').map((scope) => scope.value))];
    const [repos, contexts] = await Promise.all([
        repoNames.length > 0 ? prisma.repo.findMany({
            where: { orgId, name: { in: repoNames } },
            select: { name: true, displayName: true, external_codeHostType: true },
        }) : [],
        contextNames.length > 0 ? prisma.searchContext.findMany({
            where: { orgId, name: { in: contextNames } },
            select: { name: true, _count: { select: { repos: true } } },
        }) : [],
    ]);
    return {
        repos: repos.map((repo) => ({ name: repo.name, displayName: repo.displayName, codeHostType: repo.external_codeHostType })),
        contexts: contexts.map((context) => ({ name: context.name, repoCount: context._count.repos })),
    };
};
