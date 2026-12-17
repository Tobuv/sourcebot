import { detectLanguageFromFilename } from "@/lib/languageDetection";
import { QueryIR } from "../ir";
import type { GrepPattern } from "./gitGrep";

/**
 * The part of a code search query that unindexed search (git grep) supports:
 * content terms that must all appear in a file, negated content terms,
 * `file:` / `-file:`, `lang:`, `repo:` / `-repo:`, `reposet:` / `context:` and `rev:`.
 */
export type UnindexedQuery = {
    patterns: GrepPattern[];
    excludePatterns: GrepPattern[];
    pathPatterns: { regex: RegExp, negate: boolean }[];
    languages: string[];
    repoPatterns: { regex: RegExp, negate: boolean }[];
    repoSets: Set<string>[];
    revision?: string;
    caseSensitive: boolean;
    /** The query can't match anything (e.g. an empty query). */
    matchesNothing: boolean;
};

/** A query using a feature unindexed search doesn't support (e.g. `sym:` or `or`). */
export class UnsupportedQueryError extends Error {}

const escapeRegexp = (text: string) => text.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&');

const compile = (pattern: string, caseSensitive: boolean, what: string) => {
    try {
        return new RegExp(pattern, caseSensitive ? '' : 'i');
    } catch (error) {
        throw new UnsupportedQueryError(`Invalid ${what} regular expression "${pattern}": ${error instanceof Error ? error.message : String(error)}`);
    }
};

const unsupported = (what: string) => new UnsupportedQueryError(
    `${what} is not supported when searching a branch, tag or commit that is not indexed. ` +
    'Supported: content terms (all must appear in a file), negated terms, file:, -file:, lang:, repo:, reposet:.',
);

/** Translates a parsed query for unindexed search; throws UnsupportedQueryError for other features. */
export const toUnindexedQuery = (ir: QueryIR, { caseSensitive }: { caseSensitive: boolean }): UnindexedQuery => {
    const result: UnindexedQuery = {
        patterns: [],
        excludePatterns: [],
        pathPatterns: [],
        languages: [],
        repoPatterns: [],
        repoSets: [],
        caseSensitive,
        matchesNothing: false,
    };

    const visit = (node: QueryIR, negate: boolean) => {
        if (node.and) {
            if (negate) {
                throw unsupported('Negating a group');
            }
            (node.and.children ?? []).forEach((child) => visit(child, false));
            return;
        }
        if (node.not) {
            if (negate || !node.not.child) {
                throw unsupported('A double negation');
            }
            visit(node.not.child, true);
            return;
        }
        if (node.regexp || node.substring) {
            const isRegex = !!node.regexp;
            const pattern = node.regexp?.regexp ?? node.substring?.pattern ?? '';
            const isFileName = !!(node.regexp?.file_name ?? node.substring?.file_name);
            const isContent = !!(node.regexp?.content ?? node.substring?.content);
            if (isFileName && !isContent) {
                result.pathPatterns.push({ regex: compile(isRegex ? pattern : escapeRegexp(pattern), caseSensitive, 'file:'), negate });
                return;
            }
            if (isContent && !isFileName) {
                (negate ? result.excludePatterns : result.patterns).push({ pattern, isRegex });
                return;
            }
            // Neither, or both: a term that also matches file names.
            throw unsupported(`The term "${pattern}" (matching file names and contents)`);
        }
        if (node.language) {
            if (negate) {
                throw unsupported('-lang:');
            }
            result.languages.push(node.language.language ?? '');
            return;
        }
        if (node.repo) {
            result.repoPatterns.push({ regex: compile(node.repo.regexp ?? '', true, 'repo:'), negate });
            return;
        }
        if (node.repo_set) {
            if (negate) {
                throw unsupported('A negated reposet: or context:');
            }
            result.repoSets.push(new Set(Object.keys(node.repo_set.set ?? {})));
            return;
        }
        if (node.branch) {
            if (negate) {
                throw unsupported('-rev:');
            }
            const revision = node.branch.pattern ?? '';
            if (!revision || (result.revision !== undefined && result.revision !== revision)) {
                throw unsupported(revision ? 'More than one rev:' : 'rev:*');
            }
            result.revision = revision;
            return;
        }
        if (node.const !== undefined && node.const !== null) {
            if (node.const === negate) {
                result.matchesNothing = true;
            }
            return;
        }
        if (node.or) {
            throw unsupported('"or"');
        }
        if (node.symbol) {
            throw unsupported('sym:');
        }
        if (node.type) {
            throw unsupported('type:');
        }
        if (node.raw_config) {
            throw unsupported('archived:, fork: and visibility:');
        }
        throw unsupported(`The "${node.query ?? 'unknown'}" filter`);
    };

    visit(ir, false);
    return result;
};

/** Whether `path` passes the file:, -file: and lang: filters of `query`. */
export const matchesPathFilters = (query: Pick<UnindexedQuery, 'pathPatterns' | 'languages'>, path: string) => {
    if (!query.pathPatterns.every(({ regex, negate }) => regex.test(path) !== negate)) {
        return false;
    }
    if (query.languages.length > 0) {
        const language = detectLanguageFromFilename(path).toLowerCase();
        return query.languages.every((wanted) => wanted.toLowerCase() === language);
    }
    return true;
};

/** Whether the repository `name` passes the repo:, -repo: and reposet: filters of `query`. */
export const matchesRepoFilters = (query: Pick<UnindexedQuery, 'repoPatterns' | 'repoSets'>, name: string) =>
    query.repoPatterns.every(({ regex, negate }) => regex.test(name) !== negate) &&
    query.repoSets.every((set) => set.has(name));
