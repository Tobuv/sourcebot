import { getRepos } from "@/actions";
import { findSearchBasedSymbolDefinitions, findSearchBasedSymbolReferences } from "@/features/codeNav/api";
import { getFileSource, listCommits } from "@/features/git";
import { DEFAULT_LIST_BRANCHES_LIMIT, listBranches, MAX_LIST_BRANCHES_LIMIT } from "@/features/git/listBranchesApi";
import { search } from "@/features/search";
import type { RevisionFilter } from "@/features/search/revisionFilter";
import { isServiceError } from "@/lib/utils";
import { findConversationArtifact, readArtifactContent, saveArtifact } from "../artifacts/artifacts.server";
import type { ArtifactInfo } from "../artifacts/types";
import { DEEPSEARCH_AGENT_SOURCE } from "../constants";
import type { HostFunction } from "../sandbox/sandbox";
import type { RunContext } from "./context";
import { checkRepoScope } from "./toolMiddleware";
import { describeIncompleteSearch, searchAllRepos, type SearchAllResult, type SearchBatchResult, type SearchMatchFile } from "./searchAll";
import { getQueryRevision, getTargetRepos, parseSearchQuery, runUnindexedPart, type RefSearchOutcome } from "./analysisRefSearch";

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
    /** Runs a search restricted to `repos` (the whole scope when empty), at `revision` when given. */
    const runSearch = async (queryString: string, repos: string[], limit: number, options: Record<string, unknown>, revision?: RevisionFilter): Promise<SearchBatchResult> => {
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
            ...(revision ? { revision } : {}),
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

    /**
     * The revision a search targets: the `ref` option, else the query's `rev:`,
     * else the run's default revision. Undefined: the default branch, searched
     * as before (also for `rev:*`, every indexed branch).
     */
    const getSearchRevision = async (queryString: string, options: Record<string, unknown>) => {
        const explicit = asOptionalString(options.ref, 'ref');
        if (!explicit && !ctx.defaultRef && !/(^|[\s(])rev:/.test(queryString)) {
            return undefined;
        }
        const ir = await parseSearchQuery(queryString, {
            isRegexEnabled: options.regex !== false,
            isCaseSensitivityEnabled: options.caseSensitive === true,
        });
        const inQuery = getQueryRevision(ir);
        if (explicit && inQuery && explicit !== inQuery) {
            fail(`The query has rev:${inQuery} but options.ref is "${explicit}"; give the revision once.`);
        }
        const ref = explicit ?? inQuery ?? ctx.defaultRef;
        return ref ? { ref, ir } : undefined;
    };

    /** Splits a search at a revision between the index and git (see analysisRefSearch). */
    const planSearchAtRevision = async ({ ref, ir }: { ref: string, ir: Awaited<ReturnType<typeof parseSearchQuery>> }, options: Record<string, unknown>, maxMatches: number) =>
        runUnindexedPart({
            ir,
            ref,
            targetRepos: await getTargetRepos(ir, ctx.scopeRepos),
            caseSensitive: options.caseSensitive === true,
            maxMatches,
            signal: ctx.abortSignal,
        });

    const hasIndexedPart = (outcome: RefSearchOutcome) => outcome.plan.allRepos || outcome.indexedRepos.length > 0;

    /** Keeps the first files up to `limit` matches (a file without match lines counts as one). */
    const capFiles = (files: SearchMatchFile[], limit: number) => {
        const kept: SearchMatchFile[] = [];
        let count = 0;
        for (const file of files) {
            if (count >= limit) {
                break;
            }
            const matches = file.matches.slice(0, Math.max(limit - count, 0));
            kept.push({ ...file, matches });
            count += Math.max(matches.length, 1);
        }
        return { files: kept, matchCount: count, capped: kept.length < files.length || kept.some((file, index) => file.matches.length < files[index].matches.length) };
    };

    const describeQueryAtRevision = (name: string, queryString: string, ref: string | undefined) =>
        `sb.${name}(${JSON.stringify(queryString)}${ref ? `, { ref: ${JSON.stringify(ref)} }` : ''})`;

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
            revisionName: asOptionalString(options.ref, 'ref') ?? ctx.defaultRef,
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
            const revision = await getSearchRevision(queryString, options);

            let result: SearchBatchResult;
            if (!revision) {
                result = await runSearch(queryString, [], limit, options);
            } else {
                // At a revision: the index where it is indexed, git elsewhere.
                const outcome = await planSearchAtRevision(revision, options, limit);
                const indexed = hasIndexedPart(outcome)
                    ? await runSearch(queryString, outcome.indexedRepos, limit, options, outcome.revisionFilter)
                    : undefined;
                const merged = capFiles([...(indexed?.files ?? []), ...outcome.unindexed.files], limit);
                result = {
                    files: merged.files,
                    matchCount: merged.matchCount,
                    totalMatchCount: (indexed?.totalMatchCount ?? 0) + outcome.unindexed.totalMatchCount,
                    complete: (indexed?.complete ?? true) && outcome.unindexed.complete && !merged.capped,
                };
                if (outcome.notes.length > 0) {
                    onWarning(`${describeQueryAtRevision('search', queryString, revision.ref)}: ${outcome.notes.join(' ')}`);
                }
            }

            ctx.ledger.addSearch({
                tool: `${TOOL_PREFIX}.search`,
                query: revision ? `${queryString} (at ${revision.ref})` : queryString,
                resultCount: result.matchCount,
                resultRepos: [...new Set(result.files.map((file) => file.repo))],
            });
            if (!result.complete) {
                onWarning(`${describeQueryAtRevision('search', queryString, revision?.ref)} is incomplete: it returned ${result.matchCount} of ${result.totalMatchCount > result.matchCount ? result.totalMatchCount : 'more'} matches. Use sb.searchAll to collect every match, or narrow the query.`);
            }
            return result.files;
        },

        searchAll: async ([query, rawOptions]) => {
            const options = asOptions(rawOptions);
            const maxMatches = clampLimit(options.maxMatches, ANALYSIS_LIMITS.defaultSearchAllMatches, ANALYSIS_LIMITS.maxSearchAllMatches);
            const queryString = asString(query, 'query');
            const revision = await getSearchRevision(queryString, options);
            const listScopeRepos = async () => {
                if (ctx.scopeRepos.length > 0) {
                    return ctx.scopeRepos;
                }
                const repos = await getRepos();
                if (isServiceError(repos)) {
                    throw new HostError(repos.message);
                }
                return repos.filter((repo) => repo.indexedAt !== undefined).map((repo) => repo.repoName);
            };

            let result: SearchAllResult;
            if (!revision) {
                result = await searchAllRepos({
                    listRepos: listScopeRepos,
                    searchBatch: (repos, limit) => runSearch(queryString, repos, limit, options),
                    perCallLimit: ANALYSIS_LIMITS.maxSearchMatches,
                    maxMatches,
                    signal: ctx.abortSignal,
                });
            } else {
                // At a revision: the index where it is indexed, git elsewhere.
                const outcome = await planSearchAtRevision(revision, options, maxMatches);
                const indexed: SearchAllResult = hasIndexedPart(outcome)
                    ? await searchAllRepos({
                        listRepos: outcome.plan.allRepos ? listScopeRepos : async () => outcome.indexedRepos,
                        searchBatch: (repos, limit) => runSearch(queryString, repos, limit, options, outcome.revisionFilter),
                        perCallLimit: ANALYSIS_LIMITS.maxSearchMatches,
                        maxMatches,
                        signal: ctx.abortSignal,
                    })
                    : { files: [], complete: true, matchCount: 0, searchedRepos: 0, truncatedRepos: [], failedRepos: [], notSearchedRepos: 0 };
                const merged = capFiles([...indexed.files, ...outcome.unindexed.files], maxMatches);
                const live = outcome.unindexed;
                result = {
                    ...indexed,
                    files: merged.files,
                    matchCount: merged.matchCount,
                    searchedRepos: indexed.searchedRepos + live.searchedRepos,
                    failedRepos: [...indexed.failedRepos, ...live.failedRepos],
                    notSearchedRepos: indexed.notSearchedRepos + outcome.plan.notSearchedRepos.length,
                    complete: indexed.complete && live.complete && !merged.capped,
                    ...(merged.capped && !indexed.stoppedEarly ? { stoppedEarly: `The match limit (${maxMatches}) was reached.` } : {}),
                };
                const notes = [...outcome.notes];
                if (live.truncatedRepos.length > 0) {
                    notes.push(`The live search stopped at the match limit in: ${live.truncatedRepos.join(', ')}.`);
                }
                if (notes.length > 0) {
                    onWarning(`${describeQueryAtRevision('searchAll', queryString, revision.ref)}: ${notes.join(' ')}`);
                }
            }

            ctx.ledger.addSearch({
                tool: `${TOOL_PREFIX}.searchAll`,
                query: revision ? `${queryString} (at ${revision.ref})` : queryString,
                resultCount: result.matchCount,
                resultRepos: [...new Set(result.files.map((file) => file.repo))],
            });
            if (!result.complete) {
                onWarning(`${describeQueryAtRevision('searchAll', queryString, revision?.ref)} is incomplete: ${describeIncompleteSearch(result) || 'some repositories could not be searched completely'}.`);
            }
            return result;
        },

        readFile: async ([repo, path, ref]) => {
            const repoName = asString(repo, 'repo');
            const filePath = asString(path, 'path');
            const revision = asOptionalString(ref, 'ref') ?? ctx.defaultRef;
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
                ref: asOptionalString(options.ref, 'ref') ?? ctx.defaultRef,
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

        listBranches: async ([repo, rawOptions]) => {
            const repoName = asString(repo, 'repo');
            ensureInScope(ctx, repoName);
            const options = asOptions(rawOptions);
            const tagsOnly = options.tagsOnly === true;
            const headsOnly = options.headsOnly === true;
            if (tagsOnly && headsOnly) {
                fail('Set at most one of tagsOnly and headsOnly');
            }
            const response = await listBranches({
                repo: repoName,
                query: asOptionalString(options.query, 'query'),
                tagsOnly,
                headsOnly,
                containsCommit: asOptionalString(options.containsCommit, 'containsCommit'),
                limit: clampLimit(options.limit, DEFAULT_LIST_BRANCHES_LIMIT, MAX_LIST_BRANCHES_LIMIT),
            });
            if (isServiceError(response)) {
                throw new HostError(response.message);
            }
            ctx.ledger.addSearch({
                tool: `${TOOL_PREFIX}.listBranches`,
                query: String(options.query ?? options.containsCommit ?? ''),
                repo: repoName,
                resultCount: response.totalCount,
            });
            if (response.refs.length < response.totalCount) {
                onWarning(`sb.listBranches(${JSON.stringify(repoName)}) returned ${response.refs.length} of ${response.totalCount} branches and tags; raise limit (at most ${MAX_LIST_BRANCHES_LIMIT}) or filter with query.`);
            }
            return response.refs.map((ref) => ({
                name: ref.name,
                type: ref.type,
                commit: ref.commit,
                date: ref.date,
                subject: ref.subject,
                isDefault: ref.isDefault,
                isIndexed: ref.isIndexed,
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
