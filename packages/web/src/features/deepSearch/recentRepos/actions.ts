'use server';

import { ServiceError } from "@/lib/serviceError";
import { sew } from "@/middleware/sew";
import { withAuth } from "@/middleware/withAuth";
import { getCachedRecentlyCommittedRepos, MAX_REPOS_CHECKED, RecentRepo } from "./recentRepos.server";

/**
 * Returns the repositories the caller recently committed to (matched by the
 * commit author email), most recent first.
 */
export const getRecentlyCommittedRepos = async (): Promise<RecentRepo[] | ServiceError> => sew(() =>
    withAuth(async ({ org, user, prisma }) => {
        if (!user.email) {
            return [];
        }
        // `prisma` is scoped to the repositories the user can see.
        const repos = await prisma.repo.findMany({
            where: { orgId: org.id },
            orderBy: [{ indexedAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
            take: MAX_REPOS_CHECKED,
        });
        return getCachedRecentlyCommittedRepos(`${org.id}:${user.id}`, repos, user.email);
    }));
