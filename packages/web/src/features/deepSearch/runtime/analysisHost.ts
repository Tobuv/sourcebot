import { getRepos } from "@/actions";
import { findSearchBasedSymbolDefinitions, findSearchBasedSymbolReferences } from "@/features/codeNav/api";
import { getFileSource, listCommits } from "@/features/git";
import { search } from "@/features/search";
import { isServiceError } from "@/lib/utils";
import { findConversationArtifact, readArtifactContent, saveArtifact } from "../artifacts/artifacts.server";
import type { ArtifactInfo } from "../artifacts/types";
import { DEEPSEARCH_AGENT_SOURCE } from "../constants";
import type { HostFunction } from "../sandbox/sandbox";
import type { RunContext } from "./context";
import { checkRepoScope } from "./toolMiddleware";
import { describeIncompleteSearch, searchAllRepos, type SearchMatchFile } from "./searchAll";

export type { SearchMatchFile } from "./searchAll";

/** Limits of the host API. */
export const ANALYSIS_LIMITS = {
    defaultSearchMatches: 1_000,
    maxSearchMatches: 10_000,
    maxFileBytes: 1024 * 1024,
    maxCommits: 1_000,
    maxSymbolResults: 2_000,
    maxRepos: 10_000,
    /** Matches `sb.searchAll` collects by default / at most. */
    defaultSearchAllMatches: 20_000,
    maxSearchAllMatches: 50_000,
};

const TOOL_PREFIX = 'run_analysis';

class HostError extends Error { }

const fail = (message: string): never => {
    throw new HostError(message);
};

const asString = (value: unknown, name: string) =>
    typeof value === 'string' && value.length > 0 ? value : fail(`${name} must be a non-empty string`);
const asOptionalString = (value: unknown, name: string) =>
    value === undefined || value === null ? undefined : asString(value, name);
const asOptions = (value: unknown): Record<string, unknown> =>
    value === undefined || value === null ? {} : typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : fail('options must be an object');
const clampLimit = (value: unknown, fallback: number, max: number) => {
    if (value === undefined) {
        return fallback;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
        fail('limit must be a positive number');
    }
    return Math.min(Math.floor(value as number), max);
};

const ensureInScope = (ctx: RunContext, repo: string) => {
    const error = checkRepoScope({ repo }, ctx.scopeRepos);
    if (error) {
        fail(error);
    }
};
const inScope = (ctx: RunContext, repo: string) => ctx.scopeRepos.length === 0 || ctx.scopeRepos.includes(repo);

/**
 * Splits search chunks into the lines that contain a match.
 */
export const toMatchLines = (chunks: { content: string, contentStart: { lineNumber: number }, matchRanges: { start: { lineNumber: number } }[] }[]) => {
    const lines = new Map<number, string>();
    for (const chunk of chunks) {
        const chunkLines = chunk.content.split('\n');
        for (const range of chunk.matchRanges) {
            const index = range.start.lineNumber - chunk.contentStart.lineNumber;
            if (index >= 0 && index < chunkLines.length && !lines.has(range.start.lineNumber)) {
                lines.set(range.start.lineNumber, chunkLines[index]);
            }
        }
    }
    return [...lines.entries()].sort(([a], [b]) => a - b).map(([line, text]) => ({ line, text }));
};

/**
 * The `sb` API available to analysis code. Every call runs as the asking user,
 * is restricted to the run's search scope and is recorded in the run's sources.
 */
export const createAnalysisHost = (ctx: RunContext, {
    onArtifact,
    onWarning = () => { },
}: {
    onArtifact: (artifact: ArtifactInfo) => void,
    /** Reports something the analysis code should know about, e.g. an incomplete search. */
    onWarning?: (warning: string) => void,
}): Record<string, HostFunction> => {
    /** Runs a search restricted to `repos` (the whole scope when empty). */
    const runSearch = async (queryString: string, repos: string[], limit: number, options: Record<string, unknown>) => {
        const scoped = repos.length > 0 ? repos : ctx.scopeRepos;
        const response = await search({
            queryType: 'string',
            query: scoped.length > 0 ? `(${queryString}) reposet:${scoped.join(',')}` : queryString,
            options: {
                matches: limit,
                contextLines: 0,
                isRegexEnabled: options.regex !== false,
                isCaseSensitivityEnabled: options.caseSensitive === true,
            },
            source: DEEPSEARCH_AGENT_SOURCE,
        });
        if (isServiceError(response)) {
            throw new HostError(response.message);
        }
        const files: SearchMatchFile[] = response.files.map((file) => ({
            repo: file.repository,
            path: file.fileName.text,
            language: file.language,
            matches: toMatchLines(file.chunks),
        }));
        return {
            files,
            matchCount: response.stats.actualMatchCount,
            totalMatchCount: response.stats.totalMatchCount,
            // A crashed index shard means some files were not searched.
            complete: response.isSearchExhaustive && response.stats.crashes === 0,
        };
    };

    const findSymbols = async (kind: 'findReferences' | 'findDefinitions', [symbol, rawOptions]: unknown[]) => {
        const symbolName = asString(symbol, 'symbol');
        const options = asOptions(rawOptions);
        const repo = asOptionalString(options.repo, 'repo');
        if (repo) {
            ensureInScope(ctx, repo);
        }
        const find = kind === 'findReferences' ? findSearchBasedSymbolReferences : findSearchBasedSymbolDefinitions;
        const response = await find({
            symbolName,
            repoName: repo,
            language: asOptionalString(options.language, 'language'),
            revisionName: asOptionalString(options.ref, 'ref'),
        });
        if (isServiceError(response)) {
            throw new HostError(response.message);
        }
        const results = response.files
            .filter((file) => inScope(ctx, file.repository))
            .flatMap((file) => file.matches.map((match) => ({
                repo: file.repository,
                path: file.fileName,
                language: file.language,
                line: match.range.start.lineNumber,
                text: match.lineContent,
            })))
            .slice(0, ANALYSIS_LIMITS.maxSymbolResults);
        ctx.ledger.addSearch({
            tool: `${TOOL_PREFIX}.${kind}`,
            query: symbolName,
            repo,
            resultCount: results.length,
            resultRepos: [...new Set(results.map((result) => result.repo))],
        });
        return results;
    };

    return {
        search: async ([query, rawOptions]) => {
            const options = asOptions(rawOptions);
            const limit = clampLimit(options.limit, ANALYSIS_LIMITS.defaultSearchMatches, ANALYSIS_LIMITS.maxSearchMatches);
            const queryString = asString(query, 'query');
            const result = await runSearch(queryString, [], limit, options);
            ctx.ledger.addSearch({
                tool: `${TOOL_PREFIX}.search`,
                query: queryString,
                resultCount: result.matchCount,
                resultRepos: [...new Set(result.files.map((file) => file.repo))],
            });
            if (!result.complete) {
                onWarning(`sb.search(${JSON.stringify(queryString)}) is incomplete: it returned ${result.matchCount} of ${result.totalMatchCount > result.matchCount ? result.totalMatchCount : 'more'} matches. Use sb.searchAll to collect every match, or narrow the query.`);
            }
            return result.files;
        },

        searchAll: async ([query, rawOptions]) => {
            const options = asOptions(rawOptions);
            const maxMatches = clampLimit(options.maxMatches, ANALYSIS_LIMITS.defaultSearchAllMatches, ANALYSIS_LIMITS.maxSearchAllMatches);
            const queryString = asString(query, 'query');
            const result = await searchAllRepos({
                listRepos: async () => {
                    if (ctx.scopeRepos.length > 0) {
                        return ctx.scopeRepos;
                    }
                    const repos = await getRepos();
                    if (isServiceError(repos)) {
                        throw new HostError(repos.message);
                    }
                    return repos.filter((repo) => repo.indexedAt !== undefined).map((repo) => repo.repoName);
                },
                searchBatch: (repos, limit) => runSearch(queryString, repos, limit, options),
                perCallLimit: ANALYSIS_LIMITS.maxSearchMatches,
                maxMatches,
                signal: ctx.abortSignal,
            });
            ctx.ledger.addSearch({
                tool: `${TOOL_PREFIX}.searchAll`,
                query: queryString,
                resultCount: result.matchCount,
                resultRepos: [...new Set(result.files.map((file) => file.repo))],
            });
            if (!result.complete) {
                onWarning(`sb.searchAll(${JSON.stringify(queryString)}) is incomplete: ${describeIncompleteSearch(result)}.`);
            }
            return result;
        },

        readFile: async ([repo, path, ref]) => {
            const repoName = asString(repo, 'repo');
            const filePath = asString(path, 'path');
            const revision = asOptionalString(ref, 'ref');
            ensureInScope(ctx, repoName);
            const file = await getFileSource({ repo: repoName, path: filePath, ref: revision }, { source: DEEPSEARCH_AGENT_SOURCE });
            if (isServiceError(file)) {
                throw new HostError(file.message);
            }
            if (Buffer.byteLength(file.source, 'utf8') > ANALYSIS_LIMITS.maxFileBytes) {
                fail(`${repoName}/${filePath} is larger than ${ANALYSIS_LIMITS.maxFileBytes} bytes`);
            }
            ctx.ledger.addSource({
                type: 'file',
                repo: file.repo,
                path: file.path,
                revision: revision ?? 'HEAD',
                name: file.path.split('/').pop() ?? file.path,
            });
            return { repo: file.repo, path: file.path, language: file.language, content: file.source };
        },

        listRepos: async ([filter]) => {
            const text = asOptionalString(filter, 'filter')?.toLowerCase();
            const repos = await getRepos();
            if (isServiceError(repos)) {
                throw new HostError(repos.message);
            }
            const result = repos
                .filter((repo) => repo.indexedAt !== undefined && inScope(ctx, repo.repoName))
                .filter((repo) => !text || repo.repoName.toLowerCase().includes(text) || (repo.repoDisplayName ?? '').toLowerCase().includes(text))
                .slice(0, ANALYSIS_LIMITS.maxRepos)
                .map((repo) => ({
                    name: repo.repoName,
                    displayName: repo.repoDisplayName ?? repo.repoName,
                    codeHostType: repo.codeHostType,
                    defaultBranch: repo.defaultBranch,
                    isArchived: repo.isArchived,
                    isFork: repo.isFork,
                }));
            ctx.ledger.addSearch({
                tool: `${TOOL_PREFIX}.listRepos`,
                query: text ?? '',
                resultCount: result.length,
                resultRepos: result.map((repo) => repo.name),
            });
            return result;
        },

        findReferences: (args) => findSymbols('findReferences', args),
        findDefinitions: (args) => findSymbols('findDefinitions', args),

        listCommits: async ([repo, rawOptions]) => {
            const repoName = asString(repo, 'repo');
            ensureInScope(ctx, repoName);
            const options = asOptions(rawOptions);
            const response = await listCommits({
                repo: repoName,
                query: asOptionalString(options.query, 'query'),
                since: asOptionalString(options.since, 'since'),
                until: asOptionalString(options.until, 'until'),
                author: asOptionalString(options.author, 'author'),
                path: asOptionalString(options.path, 'path'),
                ref: asOptionalString(options.ref, 'ref'),
                maxCount: clampLimit(options.limit, 100, ANALYSIS_LIMITS.maxCommits),
            });
            if (isServiceError(response)) {
                throw new HostError(response.message);
            }
            const commits = response.commits;
            ctx.ledger.addSearch({
                tool: `${TOOL_PREFIX}.listCommits`,
                query: String(options.query ?? options.path ?? ''),
                repo: repoName,
                resultCount: commits.length,
            });
            return commits.map((commit) => ({
                hash: commit.hash,
                date: commit.date,
                authorName: commit.authorName,
                authorEmail: commit.authorEmail,
                message: commit.message,
            }));
        },

        writeFile: async ([name, content]) => {
            const text = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
            if (text === undefined) {
                fail('content must be a string or a JSON value');
            }
            const artifact = await saveArtifact({ questionId: ctx.questionId, name: asString(name, 'name'), content: text });
            onArtifact(artifact);
            return artifact;
        },

        readArtifact: async ([ref]) => {
            if (!ctx.conversationId) {
                fail('No conversation');
            }
            const artifact = await findConversationArtifact(ctx.conversationId!, asString(ref, 'id or name'));
            if (!artifact) {
                fail(`No exported file "${ref}" in this conversation`);
            }
            return readArtifactContent(artifact!);
        },
    };
};
