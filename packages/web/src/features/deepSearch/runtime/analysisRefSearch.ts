import 'server-only';

import { getRepos } from "@/actions";
import type { QueryIR } from "@/features/search/ir";
import { createRepoFilter, getQueryRevision } from "@/features/search/unindexed/queryFilters";
import { parseQuerySyntaxIntoIR } from "@/features/search/parser";
import { gitGrep } from "@/features/search/unindexed/gitGrep";
import { listFilesAtCommit } from "@/features/search/unindexed/listFiles";
import { matchesPathFilters, matchesRepoFilters, toUnindexedQuery, UnsupportedQueryError } from "@/features/search/unindexed/queryTranslator";
import { describeRefSearch, planRefSearchForUser, type RefSearchPlan, runOnUnindexedRepos } from "@/features/search/unindexed/refSearch";
import type { RevisionFilter } from "@/features/search/revisionFilter";
import { detectLanguageFromFilename } from "@/lib/languageDetection";
import { isServiceError } from "@/lib/utils";
import { withOptionalAuth } from "@/middleware/withAuth";
import { env } from "@sourcebot/shared";
import type { SearchBatchResult, SearchMatchFile } from "./searchAll";

/** Parses a search query into its IR, as the search API does. */
export const parseSearchQuery = async (query: string, options: { isRegexEnabled: boolean, isCaseSensitivityEnabled: boolean }): Promise<QueryIR> => {
    const result = await withOptionalAuth(({ prisma }) => parseQuerySyntaxIntoIR({ query, options, prisma }));
    if (isServiceError(result)) {
        throw new Error(result.message);
    }
    return result;
};

/**
 * The repositories a search at a revision targets: the scope, narrowed by the
 * query's repository filters. Undefined means every repository the user can
 * see (no scope and no repository filter): then only the index is searched.
 */
export const getTargetRepos = async (ir: QueryIR, scopeRepos: string[]): Promise<string[] | undefined> => {
    const filter = createRepoFilter(ir);
    if (scopeRepos.length > 0) {
        return filter ? scopeRepos.filter(filter) : scopeRepos;
    }
    if (!filter) {
        return undefined;
    }
    const repos = await getRepos();
    if (isServiceError(repos)) {
        throw new Error(repos.message);
    }
    return repos.map((repo) => repo.repoName).filter(filter);
};

export { getQueryRevision };

export type RefSearchOutcome = {
    plan: RefSearchPlan;
    /** The repositories searched in the index (all of them when `plan.allRepos`). */
    indexedRepos: string[];
    revisionFilter: RevisionFilter;
    /** Matches found with git in the repositories where the revision is not indexed. */
    unindexed: SearchBatchResult & {
        searchedRepos: number;
        truncatedRepos: string[];
        timedOutRepos: string[];
        failedRepos: { repo: string, error: string }[];
    };
    /** What the model should know about this search (limits, missing revisions…), if anything. */
    notes: string[];
};

/**
 * Plans a search at `ref` and runs its unindexed part (git grep, or a file
 * listing for a query without content terms); the indexed part is run by the
 * caller with `revisionFilter` over `indexedRepos`.
 */
export const runUnindexedPart = async ({
    ir,
    ref,
    targetRepos,
    caseSensitive,
    maxMatches,
    signal,
}: {
    ir: QueryIR;
    ref: string;
    targetRepos: string[] | undefined;
    caseSensitive: boolean;
    maxMatches: number;
    signal?: AbortSignal;
}): Promise<RefSearchOutcome> => {
    const empty = { files: [], matchCount: 0, totalMatchCount: 0, complete: true, searchedRepos: 0, truncatedRepos: [], timedOutRepos: [], failedRepos: [] };
    if (targetRepos && targetRepos.length === 0) {
        const plan: RefSearchPlan = {
            ref, allRepos: false, indexedRepos: [], revisionFilter: { revisions: [] }, unindexed: [], missingRepos: [], notSearchedRepos: [],
        };
        return { plan, indexedRepos: [], revisionFilter: plan.revisionFilter, unindexed: empty, notes: [] };
    }

    const plan = await planRefSearchForUser({ ref, scopeRepos: targetRepos });
    const unindexed: RefSearchOutcome['unindexed'] = { ...empty, files: [], truncatedRepos: [], timedOutRepos: [], failedRepos: [] };

    if (plan.unindexed.length > 0) {
        let query;
        try {
            query = toUnindexedQuery(ir, { caseSensitive });
        } catch (error) {
            if (error instanceof UnsupportedQueryError) {
                throw new Error(`${error.message} "${ref}" is not indexed in: ${plan.unindexed.map((target) => target.repo.name).join(', ')}. Simplify the query, or search a revision that is indexed.`);
            }
            throw error;
        }

        if (!query.matchesNothing) {
            const timeoutMs = env.UNINDEXED_SEARCH_REPO_TIMEOUT_MS;
            const includePath = (path: string) => matchesPathFilters(query, path);
            const targets: RefSearchPlan = { ...plan, unindexed: plan.unindexed.filter((target) => matchesRepoFilters(query, target.repo.name)) };
            // One match budget shared by the repositories (searched a few at a time).
            let remaining = maxMatches;
            const results = await runOnUnindexedRepos(targets, async ({ repoPath, commit }) => {
                if (remaining <= 0) {
                    return { files: [], truncated: true, timedOut: false };
                }
                const budget = remaining;
                let result: { files: { path: string, language: string, lines: { lineNumber: number, text: string }[] }[], truncated: boolean, timedOut: boolean };
                if (query.patterns.length === 0 && query.excludePatterns.length === 0) {
                    // Only file filters: the matching files, without lines.
                    const listed = await listFilesAtCommit({ repoPath, commit, includePath, maxFiles: budget, timeoutMs, signal });
                    result = {
                        files: listed.paths.map((path) => ({ path, language: detectLanguageFromFilename(path), lines: [] })),
                        truncated: listed.truncated,
                        timedOut: listed.timedOut,
                    };
                } else if (query.patterns.length === 0) {
                    throw new Error('A query with only negated terms is not supported on a revision that is not indexed.');
                } else {
                    result = await gitGrep({
                        repoPath,
                        commit,
                        patterns: query.patterns,
                        excludePatterns: query.excludePatterns,
                        caseSensitive: query.caseSensitive,
                        includePath,
                        maxMatches: budget,
                        timeoutMs,
                        signal,
                    });
                }
                remaining -= result.files.reduce((count, file) => count + Math.max(file.lines.length, 1), 0);
                return result;
            });

            for (const { repo, result, error } of results) {
                if (error !== undefined || !result) {
                    unindexed.failedRepos.push({ repo: repo.name, error: error ?? 'unknown error' });
                    continue;
                }
                unindexed.searchedRepos += 1;
                if (result.truncated) {
                    unindexed.truncatedRepos.push(repo.name);
                }
                if (result.timedOut) {
                    unindexed.timedOutRepos.push(repo.name);
                }
                for (const file of result.files) {
                    const matches = file.lines.map((line) => ({ line: line.lineNumber, text: line.text }));
                    unindexed.files.push({ repo: repo.name, path: file.path, language: file.language, matches } satisfies SearchMatchFile);
                    unindexed.matchCount += Math.max(matches.length, 1);
                }
            }
            unindexed.totalMatchCount = unindexed.matchCount;
            unindexed.complete = unindexed.truncatedRepos.length === 0 && unindexed.timedOutRepos.length === 0 && unindexed.failedRepos.length === 0;
        }
    }

    const notes = plan.allRepos || plan.missingRepos.length > 0 || plan.notSearchedRepos.length > 0 ||
        unindexed.timedOutRepos.length > 0 || unindexed.failedRepos.length > 0
        ? describeRefSearch(plan, { timedOutRepos: unindexed.timedOutRepos, failedRepos: unindexed.failedRepos })
        : [];

    return {
        plan,
        indexedRepos: plan.allRepos ? [] : plan.indexedRepos,
        revisionFilter: plan.revisionFilter,
        unindexed,
        notes,
    };
};
