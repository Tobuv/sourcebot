import 'server-only';

import { streamGit } from "@/features/git/runGit";
import { detectLanguageFromFilename } from "@/lib/languageDetection";

/** A search term: a regular expression, or literal text. */
export type GrepPattern = { pattern: string, isRegex: boolean };

export type UnindexedLine = { lineNumber: number, text: string };
export type UnindexedFile = { path: string, language: string, lines: UnindexedLine[] };

export type GitGrepResult = {
    files: UnindexedFile[];
    /** Number of matching lines returned. */
    matchCount: number;
    /** More matches exist than were returned. */
    truncated: boolean;
    timedOut: boolean;
    aborted: boolean;
    /** The search used POSIX extended regular expressions because git lacks PCRE support. */
    usedExtendedRegexp: boolean;
};

/** A search that git rejects, e.g. an invalid regular expression. */
export class UnindexedSearchError extends Error {}

/** Lines longer than this are cut. */
export const MAX_UNINDEXED_LINE_LENGTH = 2000;

const GIT_ENV_ARGS = ['-c', 'core.quotePath=false', '-c', 'grep.patternType=default'];
/** English error messages and UTF-8 aware matching, whatever the server's locale. */
export const GIT_LOCALE_ENV = { LC_ALL: 'C.UTF-8', LANG: 'C.UTF-8' };

/** Whether git supports -P. Unknown until the first search. */
let hasPcreSupport: boolean | undefined;

const escapeRegexp = (text: string) => text.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&');

/**
 * The arguments of `git grep` for `patterns`. With one or more regular
 * expressions, literal patterns are escaped; with only literal patterns, -F is used.
 */
const patternArgs = (patterns: GrepPattern[], { caseSensitive, pcre, wordMatch = false }: { caseSensitive: boolean, pcre: boolean, wordMatch?: boolean }) => {
    const allLiteral = patterns.every((pattern) => !pattern.isRegex);
    return [
        allLiteral ? '-F' : pcre ? '-P' : '-E',
        ...(caseSensitive ? [] : ['-i']),
        ...(wordMatch ? ['-w'] : []),
        ...patterns.flatMap((pattern) => ['-e', allLiteral || pattern.isRegex ? pattern.pattern : escapeRegexp(pattern.pattern)]),
    ];
};

const isPcreUnsupported = (stderr: string) => /Perl-compatible|USE_LIBPCRE|not compiled with/i.test(stderr);

/** Turns git's error message into a short one, e.g. for an invalid regular expression. */
const toSearchError = (stderr: string) => new UnindexedSearchError(
    stderr.split('\n').map((line) => line.replace(/^fatal:\s*/, '').trim()).filter(Boolean)[0] ?? 'git grep failed',
);

/** Strips the `<commit>:` prefix git adds to the paths when searching a commit. */
const stripCommit = (commit: string, path: string) => path.startsWith(`${commit}:`) ? path.slice(commit.length + 1) : path;

/**
 * Paths of the files at `commit` containing `pattern` (`git grep -l`). Used to
 * exclude files that contain a negated term.
 */
const listMatchingFiles = async ({
    repoPath, commit, pattern, caseSensitive, pathspecs, timeoutMs, signal, pcre,
}: {
    repoPath: string, commit: string, pattern: GrepPattern, caseSensitive: boolean, pathspecs: string[],
    timeoutMs: number, signal?: AbortSignal, pcre: boolean,
}) => {
    const paths = new Set<string>();
    const result = await streamGit(repoPath, [
        ...GIT_ENV_ARGS, 'grep', '-I', '-l', '-z', '--no-color',
        ...patternArgs([pattern], { caseSensitive, pcre }),
        commit, '--', ...pathspecs,
    ], {
        timeoutMs,
        signal,
        env: GIT_LOCALE_ENV,
        separator: '\0',
        onRecord: (record) => {
            if (record) {
                paths.add(stripCommit(commit, record));
            }
        },
    });
    return { paths, result };
};

/**
 * Searches the files of `commit` in the repository at `repoPath` with
 * `git grep`. Files must contain every pattern of `patterns` (the lines shown
 * match any of them) and none of `excludePatterns`. `pathspecs` narrow the
 * files git reads; `includePath` decides which files are kept.
 */
export const gitGrep = async ({
    repoPath,
    commit,
    patterns,
    excludePatterns = [],
    caseSensitive,
    pathspecs = [],
    includePath = () => true,
    wordMatch = false,
    maxMatches,
    timeoutMs,
    signal,
}: {
    repoPath: string;
    commit: string;
    patterns: GrepPattern[];
    excludePatterns?: GrepPattern[];
    caseSensitive: boolean;
    pathspecs?: string[];
    includePath?: (path: string) => boolean;
    /** Match whole words only (`git grep -w`). */
    wordMatch?: boolean;
    maxMatches: number;
    timeoutMs: number;
    signal?: AbortSignal;
}): Promise<GitGrepResult> => {
    if (patterns.length === 0) {
        throw new UnindexedSearchError('A search without a pattern cannot be run on a revision that is not indexed.');
    }
    const deadline = Date.now() + timeoutMs;
    const remaining = () => Math.max(1, deadline - Date.now());

    const run = async (pcre: boolean): Promise<GitGrepResult> => {
        const excluded = new Set<string>();
        for (const pattern of excludePatterns) {
            const { paths, result } = await listMatchingFiles({
                repoPath, commit, pattern, caseSensitive, pathspecs, timeoutMs: remaining(), signal, pcre,
            });
            if (result.exitCode !== null && result.exitCode > 1) {
                throw Object.assign(toSearchError(result.stderr), { stderr: result.stderr });
            }
            if (result.timedOut || result.aborted) {
                return { files: [], matchCount: 0, truncated: false, timedOut: result.timedOut, aborted: result.aborted, usedExtendedRegexp: !pcre };
            }
            paths.forEach((path) => excluded.add(path));
        }

        const files: UnindexedFile[] = [];
        const fileIndex = new Map<string, UnindexedFile>();
        let matchCount = 0;
        let truncated = false;

        const result = await streamGit(repoPath, [
            ...GIT_ENV_ARGS, 'grep', '-I', '-n', '--null', '--no-color',
            ...(patterns.length > 1 ? ['--all-match'] : []),
            ...patternArgs(patterns, { caseSensitive, pcre, wordMatch }),
            commit, '--', ...pathspecs,
        ], {
            timeoutMs: remaining(),
            signal,
            env: GIT_LOCALE_ENV,
            maxRecordBytes: 64 * 1024,
            onRecord: (record) => {
                // <commit>:<path>\0<line>\0<text>
                const first = record.indexOf('\0');
                const second = first === -1 ? -1 : record.indexOf('\0', first + 1);
                if (second === -1) {
                    return;
                }
                const path = stripCommit(commit, record.slice(0, first));
                const lineNumber = Number(record.slice(first + 1, second));
                if (!Number.isFinite(lineNumber) || excluded.has(path) || !includePath(path)) {
                    return;
                }
                if (matchCount >= maxMatches) {
                    truncated = true;
                    return false;
                }
                let file = fileIndex.get(path);
                if (!file) {
                    file = { path, language: detectLanguageFromFilename(path), lines: [] };
                    fileIndex.set(path, file);
                    files.push(file);
                }
                const text = record.slice(second + 1);
                file.lines.push({
                    lineNumber,
                    text: text.length > MAX_UNINDEXED_LINE_LENGTH ? text.slice(0, MAX_UNINDEXED_LINE_LENGTH) : text,
                });
                matchCount++;
            },
        });

        // Exit code 1: no match. Above 1: an error (e.g. an invalid regular expression).
        if (result.exitCode !== null && result.exitCode > 1 && !result.stopped) {
            throw Object.assign(toSearchError(result.stderr), { stderr: result.stderr });
        }
        return {
            files,
            matchCount,
            truncated,
            timedOut: result.timedOut,
            aborted: result.aborted,
            usedExtendedRegexp: !pcre && patterns.some((pattern) => pattern.isRegex),
        };
    };

    if (hasPcreSupport === false) {
        return run(false);
    }
    try {
        const result = await run(true);
        if (patterns.some((pattern) => pattern.isRegex)) {
            hasPcreSupport = true;
        }
        return result;
    } catch (error) {
        const stderr = (error as { stderr?: string }).stderr ?? '';
        if (isPcreUnsupported(stderr)) {
            hasPcreSupport = false;
            return run(false);
        }
        throw error;
    }
};

/**
 * Paths of the files at `commit` that contain `pattern`, at most `maxFiles`
 * (e.g. the candidate files of a symbol's definition).
 */
export const gitGrepFiles = async ({
    repoPath,
    commit,
    pattern,
    caseSensitive,
    wordMatch = false,
    pathspecs = [],
    maxFiles,
    timeoutMs,
    signal,
}: {
    repoPath: string;
    commit: string;
    pattern: GrepPattern;
    caseSensitive: boolean;
    wordMatch?: boolean;
    pathspecs?: string[];
    maxFiles: number;
    timeoutMs: number;
    signal?: AbortSignal;
}): Promise<{ paths: string[], truncated: boolean, timedOut: boolean }> => {
    const paths: string[] = [];
    let truncated = false;
    const result = await streamGit(repoPath, [
        ...GIT_ENV_ARGS, 'grep', '-I', '-l', '-z', '--no-color',
        ...patternArgs([pattern], { caseSensitive, pcre: hasPcreSupport !== false, wordMatch }),
        commit, '--', ...pathspecs,
    ], {
        timeoutMs,
        signal,
        env: GIT_LOCALE_ENV,
        separator: '\0',
        onRecord: (record) => {
            if (!record) {
                return;
            }
            if (paths.length >= maxFiles) {
                truncated = true;
                return false;
            }
            paths.push(stripCommit(commit, record));
        },
    });
    if (result.exitCode !== null && result.exitCode > 1 && !result.stopped) {
        throw toSearchError(result.stderr);
    }
    return { paths, truncated, timedOut: result.timedOut };
};
