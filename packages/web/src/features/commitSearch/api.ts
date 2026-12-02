import 'server-only';

import { ErrorCode } from "@/lib/errorCodes";
import { invalidGitRef, ServiceError, unexpectedError } from "@/lib/serviceError";
import { sew } from "@/middleware/sew";
import { withOptionalAuth } from "@/middleware/withAuth";
import { Org, PrismaClient, Repo } from "@sourcebot/db";
import { createLogger, getRepoPath } from "@sourcebot/shared";
import { execFile } from "child_process";
import { existsSync } from "fs";
import { StatusCodes } from "http-status-codes";
import { toGitDate, validateDateRange } from "../git/dateUtils";
import { isGitRefValid } from "../git/utils";
import { createMatcher, DiffLine, LOG_FORMAT, parseDiffLines, parseLogOutput, ParsedCommit, truncateLine } from "./parse";
import { CommitQuery, CommitQueryError, parseCommitQuery } from "./query";
import { CommitSearchRequest, CommitSearchResponse, CommitSearchResult } from "./types";

const logger = createLogger('commit-search');

const DEFAULT_LIMIT = 50;
/** Repositories searched in parallel. */
const CONCURRENCY = 4;
/** Time budget per repository for `git log`. */
const REPO_TIMEOUT_MS = 20_000;
const SHOW_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const MATCHES_PER_COMMIT = 5;
/** Candidates fetched per repository when results are filtered after `git log`. */
const MAX_CANDIDATES_PER_REPO = 1000;

class GitTimeoutError extends Error {}

const runGit = (cwd: string, args: string[], timeoutMs: number) => new Promise<string>((resolve, reject) => {
    execFile('git', args, { cwd, timeout: timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
        if (error) {
            if ((error as NodeJS.ErrnoException & { killed?: boolean }).killed) {
                reject(new GitTimeoutError(`git ${args[0]} timed out`));
                return;
            }
            reject(new Error(stderr?.toString().trim() || error.message));
            return;
        }
        resolve(stdout.toString());
    });
});

const badRequest = (message: string): ServiceError => ({
    statusCode: StatusCodes.BAD_REQUEST,
    errorCode: ErrorCode.FAILED_TO_PARSE_QUERY,
    message,
});

/** Like the repo: filter in code search: a regex on the repository name. */
const compileRepoMatcher = (pattern: string) => {
    try {
        const regex = new RegExp(pattern);
        return (name: string) => regex.test(name);
    } catch {
        return (name: string) => name.includes(pattern);
    }
}

type Candidate = { repo: Repo; commit: ParsedCommit };

/**
 * Runs a type:commit / type:diff query against the git history of the org's
 * repositories (the bare clones; no index needed). Results are newest first.
 */
export const searchCommitsForOrg = async (
    query: CommitQuery,
    {
        org,
        prisma,
        limit = DEFAULT_LIMIT,
        onExpandSearchContext,
    }: {
        org: Org;
        prisma: PrismaClient;
        limit?: number;
        onExpandSearchContext: (name: string) => Promise<string[]>;
    },
): Promise<CommitSearchResponse | ServiceError> => {
    if (query.ref !== undefined && !isGitRefValid(query.ref)) {
        return invalidGitRef(query.ref);
    }
    const dateRangeError = validateDateRange(query.since, query.until);
    if (dateRangeError) {
        return badRequest(dateRangeError);
    }

    // Repositories: `prisma` is scoped to what the user can access.
    const repoSets = [
        ...query.repoSets,
        ...await Promise.all(query.contextNames.map(onExpandSearchContext)),
    ].map((names) => new Set(names));
    const includeRepo = query.repoPatterns.map(compileRepoMatcher);
    const excludeRepo = query.excludeRepoPatterns.map(compileRepoMatcher);
    const repos = (await prisma.repo.findMany({
        where: { orgId: org.id, indexedAt: { not: null } },
        orderBy: { name: 'asc' },
    })).filter((repo) =>
        includeRepo.every((matches) => matches(repo.name)) &&
        !excludeRepo.some((matches) => matches(repo.name)) &&
        repoSets.every((set) => set.has(repo.name)) &&
        existsSync(getRepoPath(repo).path)
    );

    // Matchers for the criteria checked after `git log`.
    const caseSensitive = query.caseSensitive;
    const authorMatchers = query.authorPatterns.map((pattern) => createMatcher(pattern, { caseSensitive }));
    const excludeAuthorMatchers = query.excludeAuthorPatterns.map((pattern) => createMatcher(pattern, { caseSensitive }));
    const fileMatchers = query.filePatterns.map((pattern) => createMatcher(pattern, { caseSensitive }));
    const excludeFileMatchers = query.excludeFilePatterns.map((pattern) => createMatcher(pattern, { caseSensitive }));
    const diffMatchers = query.diffPatterns.map((pattern) => createMatcher(pattern, { caseSensitive }));
    const hasFileFilters = fileMatchers.length > 0 || excludeFileMatchers.length > 0;
    const isFileIncluded = (file: string) =>
        fileMatchers.every((matches) => matches(file)) && !excludeFileMatchers.some((matches) => matches(file));

    const needsPostFilter =
        authorMatchers.length > 1 ||
        excludeAuthorMatchers.length > 0 ||
        diffMatchers.length > 1 ||
        hasFileFilters;
    const maxCount = needsPostFilter ? Math.max(MAX_CANDIDATES_PER_REPO, limit + 1) : limit + 1;

    // Git does the cheap filtering: message, the first author and the first diff pattern.
    const logArgs = [
        'log',
        `--max-count=${maxCount}`,
        `--format=${LOG_FORMAT}`,
        '--extended-regexp',
        ...(caseSensitive ? [] : ['--regexp-ignore-case']),
        ...query.messagePatterns.map((pattern) => `--grep=${pattern}`),
        ...(query.messagePatterns.length > 1 ? ['--all-match'] : []),
        ...(query.authorPatterns.length > 0 ? [`--author=${query.authorPatterns[0]}`] : []),
        ...(query.diffPatterns.length > 0 ? [`-G${query.diffPatterns[0]}`] : []),
        ...(query.since ? [`--since=${toGitDate(query.since)}`] : []),
        ...(query.until ? [`--until=${toGitDate(query.until)}`] : []),
        ...(query.type === 'commit' && hasFileFilters ? ['--name-only'] : []),
    ];

    type RepoOutcome = { repo: Repo; status: 'ok' | 'timeout' | 'skipped'; commits: ParsedCommit[]; isCapped: boolean };
    const searchRepo = async (repo: Repo): Promise<RepoOutcome> => {
        const repoPath = getRepoPath(repo).path;
        const gitRef = query.ref ?? repo.defaultBranch ?? 'HEAD';
        try {
            await runGit(repoPath, ['rev-parse', '--verify', '--quiet', `${gitRef}^{commit}`], SHOW_TIMEOUT_MS);
        } catch {
            return { repo, status: 'skipped', commits: [], isCapped: false };
        }
        try {
            const commits = parseLogOutput(await runGit(repoPath, [...logArgs, gitRef, '--'], REPO_TIMEOUT_MS));
            return { repo, status: 'ok', commits, isCapped: commits.length >= maxCount };
        } catch (error) {
            if (error instanceof GitTimeoutError) {
                return { repo, status: 'timeout', commits: [], isCapped: false };
            }
            throw error;
        }
    };

    const outcomes: RepoOutcome[] = [];
    let nextRepo = 0;
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, repos.length) }, async () => {
        while (nextRepo < repos.length) {
            const repo = repos[nextRepo++];
            try {
                outcomes.push(await searchRepo(repo));
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                logger.warn(`Commit search failed in ${repo.name}: ${message}`);
                if (/regular expression|regex|regexp/i.test(message)) {
                    throw new CommitQueryError(`Invalid regular expression: ${message}`);
                }
                outcomes.push({ repo, status: 'skipped', commits: [], isCapped: false });
            }
        }
    }));

    // Newest first across repositories.
    const candidates: Candidate[] = outcomes
        .flatMap((outcome) => outcome.commits.map((commit) => ({ repo: outcome.repo, commit })))
        .sort((a, b) => Date.parse(b.commit.date) - Date.parse(a.commit.date));

    const authorOf = (commit: ParsedCommit) => `${commit.authorName} <${commit.authorEmail}>`;

    /** Applies the remaining criteria; returns the result or undefined when it doesn't match. */
    const evaluate = async ({ repo, commit }: Candidate): Promise<CommitSearchResult | undefined> => {
        const author = authorOf(commit);
        if (!authorMatchers.every((matches) => matches(author)) || excludeAuthorMatchers.some((matches) => matches(author))) {
            return undefined;
        }

        const base = {
            repo: repo.name,
            repoDisplayName: repo.displayName ?? repo.name,
            codeHostType: repo.external_codeHostType,
            hash: commit.hash,
            parents: commit.parents,
            authorName: commit.authorName,
            authorEmail: commit.authorEmail,
            date: commit.date,
            subject: commit.subject,
            body: commit.body,
        };

        if (query.type === 'commit') {
            if (!hasFileFilters) {
                return { ...base, matches: [], matchedFiles: [] };
            }
            const matchedFiles = commit.files.filter(isFileIncluded);
            return matchedFiles.length > 0 ? { ...base, matches: [], matchedFiles } : undefined;
        }

        if (diffMatchers.length === 0 && !hasFileFilters) {
            // type:diff with only author:/message: criteria: nothing to check in the diff.
            return { ...base, matches: [], matchedFiles: [] };
        }

        // type:diff: find the changed lines matching the search terms.
        let lines: DiffLine[];
        try {
            const restrictToPickaxe = diffMatchers.length === 1;
            const diff = await runGit(getRepoPath(repo).path, [
                'show', '--format=', '--unified=0', '--no-color', '--no-ext-diff', '--first-parent',
                // With a single term, only show the files whose changes match it.
                ...(restrictToPickaxe && query.diffPatterns.length > 0 ? [
                    '--extended-regexp',
                    ...(caseSensitive ? [] : ['--regexp-ignore-case']),
                    `-G${query.diffPatterns[0]}`,
                ] : []),
                commit.hash,
            ], SHOW_TIMEOUT_MS);
            lines = parseDiffLines(diff).filter((line) => isFileIncluded(line.file));
        } catch (error) {
            logger.debug(`Could not load the diff of ${commit.hash} in ${repo.name}: ${error instanceof Error ? error.message : String(error)}`);
            return undefined;
        }

        if (diffMatchers.length === 0) {
            // Only file filters: show the commit when an allowed file changed.
            const files = Array.from(new Set(lines.map((line) => line.file)));
            return files.length > 0 ? { ...base, matches: [], matchedFiles: files } : undefined;
        }

        // Every term must match some changed line (in the allowed files).
        if (!diffMatchers.every((matches) => lines.some((line) => matches(line.text)))) {
            return undefined;
        }
        const matching = lines.filter((line) => diffMatchers.some((matches) => matches(line.text)));
        return {
            ...base,
            matches: matching.slice(0, MATCHES_PER_COMMIT).map((line) => ({ ...line, text: truncateLine(line.text) })),
            matchedFiles: Array.from(new Set(matching.map((line) => line.file))),
        };
    };

    // Evaluate newest candidates first until `limit` results are found.
    const results: CommitSearchResult[] = [];
    let nextCandidate = 0;
    let hasMore = false;
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY * 2, candidates.length) }, async () => {
        while (nextCandidate < candidates.length && results.length < limit) {
            const index = nextCandidate++;
            const result = await evaluate(candidates[index]);
            if (result) {
                if (results.length < limit) {
                    results.push(result);
                } else {
                    hasMore = true;
                }
            }
        }
    }));
    results.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));

    return {
        type: query.type,
        results,
        searchedRepoCount: outcomes.filter((outcome) => outcome.status !== 'skipped').length,
        timedOutRepos: outcomes.filter((outcome) => outcome.status === 'timeout').map((outcome) => outcome.repo.name),
        skippedRepos: outcomes.filter((outcome) => outcome.status === 'skipped').map((outcome) => outcome.repo.name),
        isTruncated: hasMore || nextCandidate < candidates.length || outcomes.some((outcome) => outcome.isCapped),
    };
};

/** Parses a type:commit / type:diff query and runs it for the current user. */
export const searchCommits = async ({ query, isRegexEnabled, isCaseSensitivityEnabled, limit }: CommitSearchRequest): Promise<CommitSearchResponse | ServiceError> => sew(() =>
    withOptionalAuth(async ({ org, prisma }) => {
        try {
            const commitQuery = parseCommitQuery(query, { isRegexEnabled, isCaseSensitivityEnabled });
            return await searchCommitsForOrg(commitQuery, {
                org,
                prisma,
                limit,
                onExpandSearchContext: async (name) => {
                    const context = await prisma.searchContext.findUnique({
                        where: { name_orgId: { name, orgId: org.id } },
                        include: { repos: true },
                    });
                    if (!context) {
                        throw new CommitQueryError(`Search context "${name}" not found`);
                    }
                    return context.repos.map((repo) => repo.name);
                },
            });
        } catch (error) {
            if (error instanceof CommitQueryError) {
                return badRequest(error.message);
            }
            return unexpectedError(error instanceof Error ? error.message : String(error));
        }
    })
);
