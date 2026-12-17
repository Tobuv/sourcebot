import { z } from "zod";
import globToRegexp from "glob-to-regexp";
import { isServiceError } from "@/lib/utils";
import { search } from "@/features/search";
import type { SearchResponse } from "@/features/search";
import { listFilesAtCommit } from "@/features/search/unindexed/listFiles";
import { describeRefSearch, planRefSearchForUser, RefSearchPlan, runOnUnindexedRepos } from "@/features/search/unindexed/refSearch";
import escapeStringRegexp from "escape-string-regexp";
import { Source, ToolDefinition } from "./types";
import { logger } from "./logger";
import description from "./glob.txt";
import { CodeHostType } from "@sourcebot/db";
import { env } from "@sourcebot/shared";
import { getRepoInfoByName } from "@/actions";

const DEFAULT_LIMIT = 50;
const TRUNCATION_MESSAGE = `(Results truncated. Consider using a more specific pattern, specifying a repo, or increasing the limit.)`;

function globToFileRegexp(glob: string): string {
    const re = globToRegexp(glob, { extended: true, globstar: true });
    return re.source.replace(/^\^/, '');
}

const globShape = {
    pattern: z
        .string()
        .describe(`The glob pattern to match file paths against (e.g. "**/*.ts", "src/**/*.test.{ts,tsx}")`),
    path: z
        .string()
        .describe(`Restrict results to files under this subdirectory.`)
        .optional(),
    repo: z
        .string()
        .describe(`The name of the repository to search in. If not provided, searches all repositories.`)
        .optional(),
    ref: z
        .string()
        .describe(`The branch, tag or commit SHA to list files of. Defaults to the default branch. Revisions that are not indexed are listed live with git (in a limited number of repositories per call, so pass \`repo\` when you can). Use list_branches to find the exact name.`)
        .optional(),
    limit: z
        .number()
        .describe(`The maximum number of files to return (default: ${DEFAULT_LIMIT})`)
        .optional(),
};

export type GlobFile = {
    path: string;
    name: string;
    repo: string;
    revision: string;
};

export type GlobRepoInfo = {
    name: string;
    displayName: string;
    codeHostType: CodeHostType;
};

export type GlobMetadata = {
    files: GlobFile[];
    pattern: string;
    query: string;
    fileCount: number;
    repoCount: number;
    repoInfoMap: Record<string, GlobRepoInfo>;
    inputRepo?: GlobRepoInfo;
    truncated: boolean;
    /** The listed revision, when one was given. */
    ref?: string;
    /** Repositories listed live with git because `ref` is not indexed in them. */
    unindexedRepos?: string[];
    /** Repositories in which `ref` doesn't exist. */
    missingRepos?: string[];
};

export const globDefinition: ToolDefinition<'glob', typeof globShape, GlobMetadata> = {
    name: 'glob',
    title: 'Find files',
    isReadOnly: true,
    isIdempotent: true,
    description,
    inputSchema: z.object(globShape),
    execute: async ({
        pattern,
        repo,
        ref: rawRef,
        path,
        limit: _limit,
    }, context) => {
        const limit = _limit ?? DEFAULT_LIMIT;
        const ref = rawRef?.trim() || undefined;

        logger.debug('glob', { pattern, repo, ref, path, limit });

        let query = `file:${globToFileRegexp(pattern)}`;

        if (path) {
            query += ` file:${escapeStringRegexp(path)}`;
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

        const filesFromIndex = (response: SearchResponse) => response.files.map((file) => ({
            path: file.fileName.text,
            name: file.fileName.text.split('/').pop() ?? file.fileName.text,
            repo: file.repository,
            revision: ref ?? 'HEAD',
        } satisfies GlobFile));

        const toRepoInfo = (response: SearchResponse): GlobRepoInfo[] => response.repositoryInfo.map((info) => ({
            name: info.name,
            displayName: info.displayName ?? info.name,
            codeHostType: info.codeHostType,
        }));

        let files: GlobFile[];
        let truncated: boolean;
        let executedQuery: string;
        let repoInfo: GlobRepoInfo[];
        let plan: RefSearchPlan | undefined;
        let header: string[] = [];

        if (!ref) {
            executedQuery = query + repoFilter;
            const response = await searchIndex(executedQuery);
            files = filesFromIndex(response);
            truncated = !response.isSearchExhaustive;
            repoInfo = toRepoInfo(response);
        } else {
            // A revision: the index where it is indexed, git elsewhere.
            plan = await planRefSearchForUser({ ref, repo, scopeRepos: context.selectedRepos });
            const indexedQuery = query + (plan.allRepos ? repoFilter : ` reposet:${plan.indexedRepos.join(',')}`);
            const indexed = plan.allRepos || plan.indexedRepos.length > 0
                ? await searchIndex(indexedQuery, plan.revisionFilter)
                : undefined;

            const patternRegex = new RegExp(globToFileRegexp(pattern));
            const live = await runOnUnindexedRepos(plan, ({ repoPath, commit }) => listFilesAtCommit({
                repoPath,
                commit,
                includePath: (filePath) => patternRegex.test(filePath) && (!path || filePath.includes(path)),
                maxFiles: limit,
                timeoutMs: env.UNINDEXED_SEARCH_REPO_TIMEOUT_MS,
            }));

            const allFiles = [
                ...(indexed ? filesFromIndex(indexed) : []),
                ...live.flatMap(({ repo: liveRepo, result }) => (result?.paths ?? []).map((filePath) => ({
                    path: filePath,
                    name: filePath.split('/').pop() ?? filePath,
                    repo: liveRepo.name,
                    revision: ref,
                } satisfies GlobFile))),
            ];
            files = allFiles.slice(0, limit);
            truncated = allFiles.length > limit || !(indexed?.isSearchExhaustive ?? true) || live.some(({ result }) => result?.truncated);
            executedQuery = plan.unindexed.length > 0
                ? `${indexedQuery} rev:${ref} (and git ls-tree in ${plan.unindexed.length} ${plan.unindexed.length === 1 ? 'repository' : 'repositories'})`
                : `${indexedQuery} rev:${ref}`;
            repoInfo = [
                ...(indexed ? toRepoInfo(indexed) : []),
                ...live.map(({ repo: liveRepo }) => ({
                    name: liveRepo.name,
                    displayName: liveRepo.displayName ?? liveRepo.name,
                    codeHostType: liveRepo.external_codeHostType,
                })),
            ];
            if (plan.allRepos || plan.unindexed.length > 0 || plan.missingRepos.length > 0 || plan.notSearchedRepos.length > 0) {
                header = describeRefSearch(plan, {
                    timedOutRepos: live.filter(({ result }) => result?.timedOut).map(({ repo: liveRepo }) => liveRepo.name),
                    failedRepos: live.filter(({ error }) => error).map(({ repo: liveRepo, error }) => ({ repo: liveRepo.name, error: error! })),
                });
            }
        }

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
        
        const metadata: GlobMetadata = {
            files,
            pattern,
            query: executedQuery,
            fileCount: files.length,
            repoCount: new Set(files.map((f) => f.repo)).size,
            repoInfoMap,
            inputRepo: inputRepo,
            truncated,
            ...(ref ? {
                ref,
                unindexedRepos: plan?.unindexed.map((target) => target.repo.name) ?? [],
                missingRepos: plan?.missingRepos ?? [],
            } : {}),
        };

        const withHeader = (lines: string[]) => header.length > 0 ? [...header, '', ...lines] : lines;

        if (files.length === 0) {
            return {
                output: withHeader(['No files found']).join('\n'),
                metadata,
            };
        }

        const filesByRepo = new Map<string, GlobFile[]>();
        for (const file of files) {
            if (!filesByRepo.has(file.repo)) {
                filesByRepo.set(file.repo, []);
            }
            filesByRepo.get(file.repo)!.push(file);
        }

        const outputLines: string[] = [
            `Found ${files.length} file${files.length !== 1 ? 's' : ''} matching "${pattern}":`,
        ];

        for (const [repo, repoFiles] of filesByRepo) {
            outputLines.push('');
            outputLines.push(`[${repo}]`);
            for (const file of repoFiles) {
                outputLines.push(`  ${file.path}`);
            }
        }

        if (truncated) {
            outputLines.push('');
            outputLines.push(TRUNCATION_MESSAGE);
        }

        const sources: Source[] = files.map((file) => ({
            type: 'file' as const,
            repo: file.repo,
            path: file.path,
            name: file.name,
            revision: file.revision,
        }));

        return {
            output: withHeader(outputLines).join('\n'),
            metadata,
            sources,
        };
    },
};
