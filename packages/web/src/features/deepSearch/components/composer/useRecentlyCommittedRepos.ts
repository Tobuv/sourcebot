'use client';

import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { isServiceError } from "@/lib/utils";
import { getRecentlyCommittedRepos } from "@/features/deepSearch/recentRepos/actions";
import type { RecentRepo } from "@/features/deepSearch/recentRepos/recentRepos.server";

/**
 * The repositories the viewer recently committed to, most recent first, with
 * a lookup from repository name to rank. Empty for anonymous viewers.
 */
export const useRecentlyCommittedRepos = () => {
    const { data } = useQuery({
        queryKey: ['deepSearchRecentlyCommittedRepos'],
        queryFn: async (): Promise<RecentRepo[]> => {
            const result = await getRecentlyCommittedRepos();
            return isServiceError(result) ? [] : result;
        },
        staleTime: 10 * 60 * 1000,
        retry: false,
    });

    return useMemo(() => {
        const repos = data ?? [];
        const ranks = new Map(repos.map((repo, index) => [repo.name, index]));
        return { repos, ranks };
    }, [data]);
};
