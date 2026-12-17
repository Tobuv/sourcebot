import 'server-only';

import { sew } from "@/middleware/sew";
import { search } from "@/features/search";
import { invalidGitRef, notFound, ServiceError } from "@/lib/serviceError";
import { isServiceError } from "@/lib/utils";
import { withOptionalAuth } from "@/middleware/withAuth";
import { Org, PrismaClient, Repo } from "@sourcebot/db";
import { SearchResponse } from "../search/types";
import { FindRelatedSymbolsRequest, FindRelatedSymbolsResponse } from "./types";
import { QueryIR } from '../search/ir';
import escapeStringRegexp from "escape-string-regexp";
import { findPreciseRelatedSymbolsByName, toFindRelatedSymbolsResponse } from "../preciseCodeNav/api";
import { isRevisionNameValid, resolveRepoRef } from "../git/resolveRef";
import { indexedRevisionCandidates } from "../search/revisionFilter";
import { findSymbolsAtCommit, UnindexedSymbolsResponse } from "../search/unindexed/symbols";

// The maximum number of matches to return from the search API.
const MAX_REFERENCE_COUNT = 1000;

const HEAD_FILTER: QueryIR = { branch: { pattern: 'HEAD', exact: true } };

/**
 * How a symbol search at `revisionName` runs: in the index (with this branch
 * filter), or with git on a revision that is not indexed.
 */
type SymbolSearchRevision =
    | { kind: 'index', filter: QueryIR }
    | { kind: 'git', repo: Repo, commit: string, ref: string }
    | { kind: 'error', error: ServiceError };

const resolveSymbolSearchRevision = async ({ prisma, org, repoName, revisionName }: {
    prisma: PrismaClient,
    org: Org,
    repoName?: string,
    revisionName: string,
}): Promise<SymbolSearchRevision> => {
    if (revisionName === 'HEAD') {
        return { kind: 'index', filter: HEAD_FILTER };
    }
    if (!isRevisionNameValid(revisionName)) {
        return { kind: 'error', error: invalidGitRef(revisionName) };
    }
    if (!repoName) {
        // Every repository: where the revision is indexed (as a branch or a tag).
        return {
            kind: 'index',
            filter: { or: { children: indexedRevisionCandidates(revisionName).map((pattern) => ({ branch: { pattern, exact: true } })) } },
        };
    }
    const repo = await prisma.repo.findFirst({ where: { orgId: org.id, name: repoName } });
    if (!repo) {
        return { kind: 'error', error: notFound(`Repository "${repoName}" not found.`) };
    }
    const resolved = await resolveRepoRef(repo, revisionName);
    switch (resolved.kind) {
        case 'default':
            return { kind: 'index', filter: HEAD_FILTER };
        case 'indexed':
            return { kind: 'index', filter: { branch: { pattern: resolved.revision, exact: true } } };
        case 'unindexed':
            return { kind: 'git', repo, commit: resolved.commit, ref: revisionName };
        case 'missing':
            return { kind: 'error', error: notFound(`"${revisionName}" is not a branch, tag or commit of ${repoName}.`) };
    }
};

export const findSearchBasedSymbolReferences = async (props: FindRelatedSymbolsRequest): Promise<UnindexedSymbolsResponse | ServiceError> => sew(() =>
    withOptionalAuth(async ({ org, prisma }) => {
        const {
            symbolName,
            language,
            revisionName = "HEAD",
            repoName,
        } = props;

        // Prefer precise (SCIP based) results when the repo has a precise index.
        // Falls back to search based heuristics otherwise.
        if (repoName) {
            const precise = await findPreciseRelatedSymbolsByName({
                prisma,
                org,
                repoName,
                revisionName,
                symbolName,
                kind: 'references',
            });
            if (precise && !isServiceError(precise) && precise.matchCount > 0) {
                return toFindRelatedSymbolsResponse(prisma, precise);
            }
        }

        const revision = await resolveSymbolSearchRevision({ prisma, org, repoName, revisionName });
        if (revision.kind === 'error') {
            return revision.error;
        }
        if (revision.kind === 'git') {
            return findSymbolsAtCommit({ ...revision, symbolName, kind: 'references', language, maxMatches: MAX_REFERENCE_COUNT });
        }

        const query: QueryIR = {
            and: {
                children: [
                    {
                        regexp: {
                            regexp: `\\b${symbolName}\\b`,
                            case_sensitive: true,
                            file_name: false,
                            content: true,
                        }
                    },
                    revision.filter,
                    ...(language ? [getExpandedLanguageFilter(language)] : []),
                    ...(repoName ? [{
                        repo: {
                            regexp: `^${escapeStringRegexp(repoName)}$`,
                        }
                    }]: [])
                ]
            }
        }

        const searchResult = await search({
            queryType: 'ir',
            query,
            options: {
                matches: MAX_REFERENCE_COUNT,
                contextLines: 0,
            },
            source: 'sourcebot-ui-codenav',
        });

        if (isServiceError(searchResult)) {
            return searchResult;
        }

        return parseRelatedSymbolsSearchResponse(searchResult);
    }));


export const findSearchBasedSymbolDefinitions = async (props: FindRelatedSymbolsRequest): Promise<UnindexedSymbolsResponse | ServiceError> => sew(() =>
    withOptionalAuth(async ({ org, prisma }) => {
        const {
            symbolName,
            language,
            revisionName = "HEAD",
            repoName
        } = props;

        // Prefer precise (SCIP based) results when the repo has a precise index.
        // Falls back to search based heuristics otherwise.
        if (repoName) {
            const precise = await findPreciseRelatedSymbolsByName({
                prisma,
                org,
                repoName,
                revisionName,
                symbolName,
                kind: 'definitions',
            });
            if (precise && !isServiceError(precise) && precise.matchCount > 0) {
                return toFindRelatedSymbolsResponse(prisma, precise);
            }
        }

        const revision = await resolveSymbolSearchRevision({ prisma, org, repoName, revisionName });
        if (revision.kind === 'error') {
            return revision.error;
        }
        if (revision.kind === 'git') {
            return findSymbolsAtCommit({ ...revision, symbolName, kind: 'definitions', language, maxMatches: MAX_REFERENCE_COUNT });
        }

        const query: QueryIR = {
            and: {
                children: [
                    {
                        symbol: {
                            expr: {
                                regexp: {
                                    regexp: `\\b${symbolName}\\b`,
                                    case_sensitive: true,
                                    file_name: false,
                                    content: true,
                                }
                            },
                        }
                    },
                    revision.filter,
                    ...(language ? [getExpandedLanguageFilter(language)] : []),
                    ...(repoName ? [{
                        repo: {
                            regexp: `^${escapeStringRegexp(repoName)}$`,
                        }
                    }]: [])
                ]
            }
        }

        const searchResult = await search({
            queryType: 'ir',
            query,
            options: {
                matches: MAX_REFERENCE_COUNT,
                contextLines: 0,
            },
            source: 'sourcebot-ui-codenav',
        });

        if (isServiceError(searchResult)) {
            return searchResult;
        }

        return parseRelatedSymbolsSearchResponse(searchResult);
    }));

const parseRelatedSymbolsSearchResponse = (searchResult: SearchResponse): FindRelatedSymbolsResponse => {
    return {
        stats: {
            matchCount: searchResult.stats.actualMatchCount,
        },
        files: searchResult.files.flatMap((file) => {
            const chunks = file.chunks;

            return {
                fileName: file.fileName.text,
                repository: file.repository,
                repositoryId: file.repositoryId,
                webUrl: file.webUrl,
                language: file.language,
                matches: chunks.flatMap((chunk) => {
                    return chunk.matchRanges.map((range) => ({
                        lineContent: chunk.content,
                        range: range,
                    }))
                })
            }
        }).filter((file) => file.matches.length > 0),
        repositoryInfo: searchResult.repositoryInfo
    };
}

// Expands the language filter to include all variants of the language.
const getExpandedLanguageFilter = (language: string): QueryIR => {
    switch (language) {
        case "C":
        case "C++":
            return {
                or: {
                    children: [
                        {
                            language: {
                                language: "C++"
                            }
                        },
                        {
                            language: {
                                language: "C"
                            }
                        }
                    ]
                }
            }
        case "TypeScript":
        case "JavaScript":
        case "JSX":
        case "TSX":
            return {
                or: {
                    children: [
                        {
                            language: {
                                language: "TypeScript",
                            }
                        },
                        {
                            language: {
                                language: "JavaScript",
                            }
                        },
                        {
                            language: {
                                language: "JSX",
                            }
                        },
                        {
                            language: {
                                language: "TSX",
                            }
                        },
                    ]
                },
            }
        default:
            return {
                language: {
                    language: language,
                },
            }
    }
}