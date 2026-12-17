'use server';

import { getIndexedRevisions } from "@/features/git/resolveRef";
import { sew } from "@/middleware/sew";
import { withOptionalAuth } from "@/middleware/withAuth";
import type { QueryIR } from "./ir";
import { parseQuerySyntaxIntoIR } from "./parser";
import { createRepoFilter, getQueryRevision } from "./unindexed/queryFilters";

/** Most repositories checked for one query. */
const MAX_CHECKED_REPOS = 50;

export type UnindexedRevisionNotice = {
    ref: string;
    /** Repositories the query targets (the first 50) where the revision is not indexed. */
    repos: string[];
};

/**
 * For a code search with `rev:` restricted to some repositories (repo:,
 * reposet:, context:): the repositories where that branch or tag is not
 * indexed, which the search does not cover. Null when there is nothing to say.
 */
export const getUnindexedRevisionNotice = async ({
    query,
    isRegexEnabled = false,
    isCaseSensitivityEnabled = false,
}: {
    query: string;
    isRegexEnabled?: boolean;
    isCaseSensitivityEnabled?: boolean;
}) => sew(() =>
    withOptionalAuth(async ({ org, prisma }): Promise<UnindexedRevisionNotice | null> => {
        if (!/(^|[\s(])rev:/.test(query)) {
            return null;
        }
        let ir: QueryIR;
        let ref: string | undefined;
        try {
            ir = await parseQuerySyntaxIntoIR({ query, options: { isRegexEnabled, isCaseSensitivityEnabled }, prisma });
            ref = getQueryRevision(ir);
        } catch {
            return null;
        }
        const matchesRepo = createRepoFilter(ir);
        if (!ref || ref === 'HEAD' || !matchesRepo) {
            return null;
        }

        const repos = await prisma.repo.findMany({
            where: { orgId: org.id, indexedAt: { not: null } },
            select: { name: true, defaultBranch: true, metadata: true },
            orderBy: { name: 'asc' },
        });
        const unindexed = repos
            .filter((repo) => matchesRepo(repo.name))
            .slice(0, MAX_CHECKED_REPOS)
            .filter((repo) => {
                if (repo.defaultBranch && (ref === repo.defaultBranch || ref === `refs/heads/${repo.defaultBranch}`)) {
                    return false;
                }
                // Like the search: rev: matches the branches and tags whose name contains it.
                return !getIndexedRevisions(repo).some((revision) => revision.includes(ref));
            })
            .map((repo) => repo.name);
        return unindexed.length > 0 ? { ref, repos: unindexed } : null;
    }));
