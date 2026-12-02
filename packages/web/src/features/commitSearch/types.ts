import { z } from "zod";

/** Commit and diff search. Shared between the client and the server. */

export const MAX_COMMIT_SEARCH_RESULTS = 200;

export const commitSearchRequestSchema = z.object({
    /** A search query with type:commit or type:diff, e.g. `type:diff author:alice retry`. */
    query: z.string().min(1),
    isRegexEnabled: z.boolean().optional(),
    isCaseSensitivityEnabled: z.boolean().optional(),
    limit: z.number().int().positive().max(MAX_COMMIT_SEARCH_RESULTS).optional(),
});
export type CommitSearchRequest = z.infer<typeof commitSearchRequestSchema>;

export const commitSearchMatchSchema = z.object({
    file: z.string(),
    type: z.enum(['added', 'removed']),
    /** Line number in the new file (added) or the old file (removed). */
    line: z.number().optional(),
    text: z.string(),
});
export type CommitSearchMatch = z.infer<typeof commitSearchMatchSchema>;

export const commitSearchResultSchema = z.object({
    repo: z.string(),
    repoDisplayName: z.string(),
    codeHostType: z.string(),
    hash: z.string(),
    parents: z.array(z.string()),
    authorName: z.string(),
    authorEmail: z.string(),
    date: z.string(),
    subject: z.string(),
    body: z.string(),
    /** Changed lines matching the search terms (type:diff, up to a few per commit). */
    matches: z.array(commitSearchMatchSchema),
    /** Files with matching changed lines (type:diff) or matching file: filters (type:commit). */
    matchedFiles: z.array(z.string()),
});
export type CommitSearchResult = z.infer<typeof commitSearchResultSchema>;

export const commitSearchResponseSchema = z.object({
    type: z.enum(['commit', 'diff']),
    results: z.array(commitSearchResultSchema),
    /** Number of repositories searched. */
    searchedRepoCount: z.number(),
    /** Repositories that didn't finish in time; their results may be incomplete. */
    timedOutRepos: z.array(z.string()),
    /** Repositories skipped because the branch doesn't exist in them. */
    skippedRepos: z.array(z.string()),
    /** More results exist than `limit`. */
    isTruncated: z.boolean(),
});
export type CommitSearchResponse = z.infer<typeof commitSearchResponseSchema>;
