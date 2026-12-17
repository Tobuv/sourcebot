import { z } from "zod";
import { isServiceError } from "@/lib/utils";
import { searchCommits } from "@/features/commitSearch/api";
import { MAX_COMMIT_SEARCH_RESULTS } from "@/features/commitSearch/types";
import { parseCommitQuery } from "@/features/commitSearch/query";
import { ToolDefinition } from "./types";
import { logger } from "./logger";
import description from "./searchCommits.txt";

const DEFAULT_LIMIT = 30;

const searchCommitsShape = {
    query: z.string().describe('A search query containing type:commit or type:diff, e.g. `type:diff repo:api retryPolicy`.'),
    isRegexEnabled: z.boolean().optional().describe('Interpret search terms as regular expressions (default: literal).'),
    isCaseSensitivityEnabled: z.boolean().optional().describe('Case-sensitive matching (default: case-insensitive).'),
    limit: z.number().int().positive().max(MAX_COMMIT_SEARCH_RESULTS).optional()
        .describe(`Maximum number of commits to return (default ${DEFAULT_LIMIT}).`),
};

export type SearchCommitsMetadata = {
    query: string;
    isRegexEnabled: boolean;
    isCaseSensitivityEnabled: boolean;
    resultCount: number;
    searchedRepoCount: number;
    isTruncated: boolean;
    timedOutRepos: string[];
    /** The repositories the returned commits belong to. */
    repos: string[];
};

export const searchCommitsDefinition: ToolDefinition<"search_commits", typeof searchCommitsShape, SearchCommitsMetadata> = {
    name: "search_commits",
    title: "Search commits",
    isReadOnly: true,
    isIdempotent: true,
    description,
    inputSchema: z.object(searchCommitsShape),
    execute: async ({ query, isRegexEnabled = false, isCaseSensitivityEnabled = false, limit }) => {
        logger.debug('search_commits', { query, isRegexEnabled, isCaseSensitivityEnabled, limit });

        const response = await searchCommits({ query, isRegexEnabled, isCaseSensitivityEnabled, limit: limit ?? DEFAULT_LIMIT });
        if (isServiceError(response)) {
            throw new Error(response.message);
        }

        const lines: string[] = [
            `Found ${response.results.length} commit(s) in ${response.searchedRepoCount} repositor${response.searchedRepoCount === 1 ? 'y' : 'ies'}${response.isTruncated ? ' (more exist; narrow the search to see them)' : ''}.`,
        ];
        if (response.timedOutRepos.length > 0) {
            lines.push(`Search timed out (results may be incomplete) in: ${response.timedOutRepos.join(', ')}`);
        }
        if (response.skippedRepos.length > 0) {
            lines.push(`Skipped (branch not found): ${response.skippedRepos.join(', ')}`);
        }
        if (parseCommitQuery(query, { isRegexEnabled, isCaseSensitivityEnabled }).allBranches) {
            lines.push('Searched the history of every branch and tag (rev:*). Use list_branches with containsCommit to see which branches and tags contain a commit.');
        }
        for (const result of response.results) {
            lines.push('');
            lines.push(`${result.repo} ${result.hash.slice(0, 12)} ${result.date} ${result.authorName} <${result.authorEmail}>`);
            lines.push(`  ${result.subject}`);
            for (const match of result.matches) {
                lines.push(`  ${match.type === 'added' ? '+' : '-'} ${match.file}${match.line ? `:${match.line}` : ''}: ${match.text.trim()}`);
            }
            if (result.matchedFiles.length > result.matches.length) {
                lines.push(`  (${response.type === 'diff' ? 'matching changes in' : 'matching files'}: ${result.matchedFiles.slice(0, 10).join(', ')}${result.matchedFiles.length > 10 ? ', …' : ''})`);
            }
        }

        return {
            output: lines.join('\n'),
            metadata: {
                query,
                isRegexEnabled,
                isCaseSensitivityEnabled,
                resultCount: response.results.length,
                searchedRepoCount: response.searchedRepoCount,
                isTruncated: response.isTruncated,
                timedOutRepos: response.timedOutRepos,
                repos: [...new Set(response.results.map((result) => result.repo))],
            },
        };
    },
};
