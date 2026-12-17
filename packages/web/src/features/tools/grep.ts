import { z } from "zod";
import globToRegexp from "glob-to-regexp";
import { isServiceError } from "@/lib/utils";
import { search } from "@/features/search";
import type { SearchResponse } from "@/features/search";
import { gitGrep } from "@/features/search/unindexed/gitGrep";
import { describeRefSearch, globToPathspecs, planRefSearchForUser, RefSearchPlan, runOnUnindexedRepos } from "@/features/search/unindexed/refSearch";
import escapeStringRegexp from "escape-string-regexp";
import { Source, ToolDefinition } from "./types";
import { logger } from "./logger";
import description from "./grep.txt";
import { CodeHostType } from "@sourcebot/db";
import { env } from "@sourcebot/shared";
import { getRepoInfoByName } from "@/actions";
import { getTruncationMessage } from "./utils";

const DEFAULT_LIMIT = 100;
const DEFAULT_GROUP_BY_REPO_LIMIT = 10_000;
const MAX_LINE_LENGTH = 2000;
const MAX_LINE_SUFFIX = `... (line truncated to ${MAX_LINE_LENGTH} chars)`;
const TRUNCATION_MESSAGE = `(Results truncated. Consider using a more specific path or pattern, specifying a repo, or increasing the limit.)`;

function globToFileRegexp(glob: string): string {
    const re = globToRegexp(glob, { extended: true, globstar: true });
    return re.source.replace(/^\^/, '');
}

const grepShape = {
    pattern: z
        .string()
        .describe(`The regex pattern to search for in file contents`),
    path: z
        .string()
        .describe(`The directory to search in. Defaults to the repository root.`)
        .optional(),
    include: z
        .string()
        .describe(`File pattern to include in the search (e.g. "*.js", "*.{ts,tsx}")`)
        .optional(),
    repo: z
        .string()
        .describe(`The name of the repository to search in. If not provided, searches all repositories.`)
        .optional(),
    ref: z
        .string()
        .describe(`The branch, tag or commit SHA to search. Defaults to the default branch. Indexed branches and tags are searched in the index; other revisions are searched live with git (slower, and only in a limited number of repositories per call, so pass \`repo\` when you can). Use list_branches to find the exact name.`)
        .optional(),
    limit: z
        .number()
        .describe(`The maximum number of matches to return (default: ${DEFAULT_LIMIT} when groupByRepo=false, ${DEFAULT_GROUP_BY_REPO_LIMIT} when groupByRepo=true)`)
        .optional(),
    groupByRepo: z
        .boolean()
        .optional()
        .describe(`If true, returns a summary of match counts grouped by repository instead of individual file results.`),
};

export type GrepFile = {
    path: string;
    name: string;
    repo: string;
    revision: string;
};

export type GrepRepoInfo = {
    name: string;
    displayName: string;
    codeHostType: CodeHostType;
};

export type GrepMetadata = {
    files: GrepFile[];
    pattern: string;
    query: string;
    matchCount: number;
    repoCount: number;
    repoInfoMap: Record<string, GrepRepoInfo>;
    inputRepo?: GrepRepoInfo;
    groupByRepo: boolean;
    /** The searched revision, when one was given. */
    ref?: string;
    /** Repositories searched live with git because `ref` is not indexed in them. */
    unindexedRepos?: string[];
    /** Repositories in which `ref` doesn't exist. */
    missingRepos?: string[];
};

/** A file with matches, from the index or from git. */
type GrepHit = {
    repo: string;
    path: string;
    lines: { lineNumber: number, text: string }[];
    matchCount: number;
};

const hitsFromIndex = (response: SearchResponse): GrepHit[] => response.files.map((file) => ({
    repo: file.repository,
    path: file.fileName.text,
    lines: file.chunks.flatMap((chunk) => chunk.content.split('\n')
        .map((text, i) => ({ lineNumber: chunk.contentStart.lineNumber + i, text }))
        .filter((line) => line.text.trim())),
    matchCount: file.chunks.reduce((acc, chunk) => acc + chunk.matchRanges.length, 0),
}));

/** Keeps the files of the first `limit` matches. */
const limitHits = (hits: GrepHit[], limit: number) => {
    const kept: GrepHit[] = [];
    let total = 0;
    for (const hit of hits) {
        if (total >= limit) {
            return { hits: kept, truncated: true };
        }
        kept.push(hit);
        total += hit.matchCount;
    }
    return { hits: kept, truncated: false };
};

type SearchOutcome = {
    hits: GrepHit[];
    /** Every match within the limit was returned. */
    isExhaustive: boolean;
    query: string;
    repoInfo: GrepRepoInfo[];
    plan?: RefSearchPlan;
    /** How a search at a revision was run (index, git, missing…). */
    header: string[];
};

export const grepDefinition: ToolDefinition<'grep', typeof grepShape, GrepMetadata> = {
    name: 'grep',
    title: 'Search code',
    isReadOnly: true,
    isIdempotent: true,
    description,
    inputSchema: z.object(grepShape),
    execute: async ({
        pattern,
        path,
        include,
        repo,
        ref: rawRef,
        limit: _limit,
        groupByRepo = false,
    }, context) => {

        const limit = _limit ?? (groupByRepo ? DEFAULT_GROUP_BY_REPO_LIMIT : DEFAULT_LIMIT);
        const ref = rawRef?.trim() || undefined;

        logger.debug('grep', { pattern, path, include, repo, ref, limit, groupByRepo });

        const quotedPattern = `"${pattern.replace(/"/g, '\\"')}"`;
        let query = quotedPattern;

        if (path) {
            query += ` file:${escapeStringRegexp(path)}`;
        }

        if (include) {
            query += ` file:${globToFileRegexp(include)}`;
        }

        const repoFilter = repo
            ? ` repo:${escapeStringRegexp(repo)}`
            : context.selectedRepos && context.selectedRepos.length > 0
                ? ` reposet:${context.selectedRepos.join(',')}`
                : '';

        const searchIndex = async (fullQuery: string, revision?: RefSearchPlan['revisionFilter']) => {
            const response = await search({
                queryType: 'string',
                query: fullQuery,
                options: {
                    matches: limit,
                    contextLines: 0,
                    isCaseSensitivityEnabled: true,
                    isRegexEnabled: true,
                },
                source: context.source,
                revision,
            });
            if (isServiceError(response)) {
                throw new Error(response.message);
            }
            return response;
        };

        const toRepoInfo = (response: SearchResponse): GrepRepoInfo[] => response.repositoryInfo.map((info) => ({
            name: info.name,
            displayName: info.displayName ?? info.name,
            codeHostType: info.codeHostType,
        }));

        const run = async (): Promise<SearchOutcome> => {
            if (!ref) {
                const fullQuery = query + repoFilter;
                const response = await searchIndex(fullQuery);
                return { hits: hitsFromIndex(response), isExhaustive: response.isSearchExhaustive, query: fullQuery, repoInfo: toRepoInfo(response), header: [] };
            }

            // A revision: the index where it is indexed, git elsewhere.
            const plan = await planRefSearchForUser({ ref, repo, scopeRepos: context.selectedRepos });
            const indexedQuery = query + (plan.allRepos ? repoFilter : ` reposet:${plan.indexedRepos.join(',')}`);
            const indexed = plan.allRepos || plan.indexedRepos.length > 0
                ? await searchIndex(indexedQuery, plan.revisionFilter)
                : undefined;

            const includeRegex = include ? new RegExp(globToFileRegexp(include)) : undefined;
            const live = await runOnUnindexedRepos(plan, ({ repoPath, commit }) => gitGrep({
                repoPath,
                commit,
                patterns: [{ pattern, isRegex: true }],
                caseSensitive: true,
                pathspecs: include ? globToPathspecs(include) : [],
                includePath: (filePath) => (!path || filePath.includes(path)) && (!includeRegex || includeRegex.test(filePath)),
                maxMatches: limit,
                timeoutMs: env.UNINDEXED_SEARCH_REPO_TIMEOUT_MS,
            }));

            const liveHits: GrepHit[] = live.flatMap(({ repo: liveRepo, result }) => (result?.files ?? []).map((file) => ({
                repo: liveRepo.name,
                path: file.path,
                lines: file.lines,
                matchCount: file.lines.length,
            })));
            const limited = limitHits([...(indexed ? hitsFromIndex(indexed) : []), ...liveHits], limit);
            const timedOutRepos = live.filter(({ result }) => result?.timedOut).map(({ repo: liveRepo }) => liveRepo.name);
            const failedRepos = live.filter(({ error }) => error).map(({ repo: liveRepo, error }) => ({ repo: liveRepo.name, error: error! }));

            const header = plan.allRepos || plan.unindexed.length > 0 || plan.missingRepos.length > 0 || plan.notSearchedRepos.length > 0
                ? describeRefSearch(plan, { timedOutRepos, failedRepos })
                : [];

            return {
                hits: limited.hits,
                isExhaustive: (indexed?.isSearchExhaustive ?? true) && !limited.truncated && !live.some(({ result }) => result?.truncated),
                query: plan.unindexed.length > 0
                    ? `${indexedQuery} rev:${ref} (and git grep in ${plan.unindexed.length} ${plan.unindexed.length === 1 ? 'repository' : 'repositories'})`
                    : `${indexedQuery} rev:${ref}`,
                repoInfo: [
                    ...(indexed ? toRepoInfo(indexed) : []),
                    ...live.map(({ repo: liveRepo }) => ({
                        name: liveRepo.name,
                        displayName: liveRepo.displayName ?? liveRepo.name,
                        codeHostType: liveRepo.external_codeHostType,
                    })),
                ],
                plan,
                header,
            };
        };

        const { hits, isExhaustive, query: executedQuery, repoInfo, plan, header } = await run();

        const files = hits.map((hit) => ({
            path: hit.path,
            name: hit.path.split('/').pop() ?? hit.path,
            repo: hit.repo,
            revision: ref ?? 'HEAD',
        } satisfies GrepFile));

        const repoInfoMap = Object.fromEntries(repoInfo.map((info) => [info.name, info]));

        const inputRepoResult = repo ? await getRepoInfoByName(repo) : undefined;
        if (isServiceError(inputRepoResult)) {
            throw new Error(`Repository "${repo}" not found.`);
        }

        const inputRepo = inputRepoResult ? {
            name: inputRepoResult.name,
            displayName: inputRepoResult.displayName ?? inputRepoResult.name,
            codeHostType: inputRepoResult.codeHostType,
        } : undefined;

        const actualMatches = hits.reduce((acc, hit) => acc + hit.matchCount, 0);

        const metadata: GrepMetadata = {
            files,
            pattern,
            query: executedQuery,
            matchCount: actualMatches,
            repoCount: new Set(files.map((f) => f.repo)).size,
            repoInfoMap,
            inputRepo,
            groupByRepo,
            ...(ref ? {
                ref,
                unindexedRepos: plan?.unindexed.map((target) => target.repo.name) ?? [],
                missingRepos: plan?.missingRepos ?? [],
            } : {}),
        };

        const totalFiles = hits.length;
        const withHeader = (lines: string[]) => header.length > 0 ? [...header, '', ...lines] : lines;

        if (totalFiles === 0) {
            return {
                output: withHeader(['No files found']).join('\n'),
                metadata,
            };
        }

        if (groupByRepo) {
            const repoCounts = new Map<string, { matches: number; files: number }>();
            for (const hit of hits) {
                const existing = repoCounts.get(hit.repo) ?? { matches: 0, files: 0 };
                repoCounts.set(hit.repo, { matches: existing.matches + hit.matchCount, files: existing.files + 1 });
            }

            const outputLines: string[] = [
                `Found matches in ${repoCounts.size} ${repoCounts.size === 1 ? 'repository' : 'repositories'}:`,
            ];
            for (const [repoName, { matches, files }] of repoCounts) {
                outputLines.push(`  ${repoName}: ${matches} ${matches === 1 ? 'match' : 'matches'} in ${files} ${files === 1 ? 'file' : 'files'}`);
            }

            if (!repo && context.selectedRepos && context.selectedRepos.length > 0) {
                // Repositories without the revision, or not searched, are listed in the header.
                const notSearched = new Set([...(plan?.missingRepos ?? []), ...(plan?.notSearchedRepos ?? [])]);
                const noMatches = context.selectedRepos.filter((name) => !repoCounts.has(name) && !notSearched.has(name));
                if (noMatches.length > 0) {
                    outputLines.push(`${isExhaustive ? 'No matches' : 'No matches found within the limit'} in ${noMatches.length} of the ${context.selectedRepos.length} searched repositories: ${noMatches.join(', ')}`);
                }
            }

            if (!isExhaustive) {
                outputLines.push('');
                outputLines.push(TRUNCATION_MESSAGE);
            }

            return {
                output: withHeader(outputLines).join('\n'),
                metadata,
                // @note: we explicitly do not include sources here because `output` does not
                // contain any file sources. We previously _did_ include sources here, but it
                // was causing performance issues when a search returned a large (1k+) matches.
                sources: undefined,
            };
        } else {
            const outputLines: string[] = [
                `Found ${actualMatches} match${actualMatches !== 1 ? 'es' : ''} in ${totalFiles} file${totalFiles !== 1 ? 's' : ''}`,
            ];

            for (const hit of hits) {
                outputLines.push('');
                outputLines.push(`[${hit.repo}] ${hit.path}:`);
                for (const { lineNumber, text } of hit.lines) {
                    const line = text.length > MAX_LINE_LENGTH
                        ? text.substring(0, MAX_LINE_LENGTH) + MAX_LINE_SUFFIX
                        : text;
                    outputLines.push(`  ${lineNumber}: ${line}`);
                }
            }

            if (!isExhaustive) {
                outputLines.push('');
                outputLines.push(repo
                    ? TRUNCATION_MESSAGE
                    : getTruncationMessage({
                        shownRepos: Array.from(new Set(hits.map((hit) => hit.repo))),
                        scopeRepos: context.selectedRepos,
                    }));
            }

            const sources: Source[] = files.map((file) => ({
                type: 'file' as const,
                repo: file.repo,
                path: file.path,
                name: file.path.split('/').pop() ?? file.path,
                revision: file.revision,
            }));

            return {
                output: withHeader(outputLines).join('\n'),
                metadata,
                sources,
            };
        }
    },
};
