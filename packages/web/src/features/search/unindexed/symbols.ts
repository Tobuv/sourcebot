import 'server-only';

import { getBrowsePath } from "@/app/(app)/browse/hooks/utils";
import { detectLanguageFromFilename } from "@/lib/languageDetection";
import { Repo } from "@sourcebot/db";
import { env, getRepoPath } from "@sourcebot/shared";
import type { FindRelatedSymbolsResponse } from "../../codeNav/types";
import { findDefinitionsWithCtags } from "./ctags";
import { gitGrep, gitGrepFiles } from "./gitGrep";

/** Files searched for the definitions of a symbol: those containing the word. */
export const MAX_DEFINITION_CANDIDATE_FILES = 200;

export type UnindexedSymbolsResponse = FindRelatedSymbolsResponse & {
    /** The revision is not indexed: the results come from git. */
    isUnindexed?: boolean;
    /** Definitions found by pattern because universal-ctags is not installed. */
    isApproximate?: boolean;
};

const escapeRegexp = (text: string) => text.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&');

/** The languages matched by a language filter, like the code navigation search (C/C++, JS/TS variants). */
const expandLanguages = (language: string): string[] => {
    switch (language) {
        case 'C':
        case 'C++':
            return ['c', 'c++'];
        case 'TypeScript':
        case 'JavaScript':
        case 'JSX':
        case 'TSX':
            return ['typescript', 'javascript', 'jsx', 'tsx'];
        default:
            return [language.toLowerCase()];
    }
};

/** Lines that look like a definition of `symbol`, when ctags is not available. */
const definitionPattern = (symbol: string) => {
    const name = escapeRegexp(symbol);
    return `\\b(func|function|def|class|interface|type|struct|enum|trait|fn|module|object|record|protocol)[[:space:]]+(\\([^)]*\\)[[:space:]]*)?${name}\\b|\\b(const|let|var|val)[[:space:]]+${name}\\b`;
};

/**
 * Finds the references or definitions of `symbolName` at `commit` of `repo`,
 * a revision that is not indexed: references are whole-word matches (git grep
 * -w); definitions are found by universal-ctags in the files containing the word.
 */
export const findSymbolsAtCommit = async ({
    repo,
    commit,
    ref,
    symbolName,
    kind,
    language,
    maxMatches,
}: {
    repo: Repo;
    commit: string;
    ref: string;
    symbolName: string;
    kind: 'references' | 'definitions';
    language?: string;
    maxMatches: number;
}): Promise<UnindexedSymbolsResponse> => {
    const repoPath = getRepoPath(repo).path;
    const timeoutMs = env.UNINDEXED_SEARCH_REPO_TIMEOUT_MS;
    const languages = language ? expandLanguages(language) : undefined;
    const includePath = (path: string) => !languages || languages.includes(detectLanguageFromFilename(path).toLowerCase());
    const word = new RegExp(`(?<![\\w$])${escapeRegexp(symbolName)}(?![\\w$])`, 'g');

    type Line = { path: string, lineNumber: number, text: string };
    let lines: Line[] = [];
    let isApproximate = false;

    if (kind === 'references') {
        const result = await gitGrep({
            repoPath, commit, caseSensitive: true, wordMatch: true, includePath, maxMatches, timeoutMs,
            patterns: [{ pattern: symbolName, isRegex: false }],
        });
        lines = result.files.flatMap((file) => file.lines.map((line) => ({ path: file.path, ...line })));
    } else {
        const candidates = await gitGrepFiles({
            repoPath, commit, caseSensitive: true, wordMatch: true, maxFiles: MAX_DEFINITION_CANDIDATE_FILES, timeoutMs,
            pattern: { pattern: symbolName, isRegex: false },
        });
        const paths = candidates.paths.filter(includePath);
        const definitions = await findDefinitionsWithCtags({ repoPath, commit, symbol: symbolName, paths, timeoutMs });
        if (definitions) {
            lines = definitions.map(({ path, lineNumber, text }) => ({ path, lineNumber, text }));
        } else {
            isApproximate = true;
            const result = await gitGrep({
                repoPath, commit, caseSensitive: true, includePath, maxMatches, timeoutMs,
                patterns: [{ pattern: definitionPattern(symbolName), isRegex: true }],
                pathspecs: paths.length > 0 ? paths.map((path) => `:(literal)${path}`) : undefined,
            });
            lines = result.files.flatMap((file) => file.lines.map((line) => ({ path: file.path, ...line })));
        }
    }

    const byPath = new Map<string, FindRelatedSymbolsResponse['files'][number]>();
    let matchCount = 0;
    for (const line of lines.slice(0, maxMatches)) {
        let file = byPath.get(line.path);
        if (!file) {
            file = {
                fileName: line.path,
                repository: repo.name,
                repositoryId: repo.id,
                webUrl: `${env.AUTH_URL}${getBrowsePath({ repoName: repo.name, path: line.path, pathType: 'blob', revisionName: ref })}`,
                language: detectLanguageFromFilename(line.path),
                matches: [],
            };
            byPath.set(line.path, file);
        }
        const columns = Array.from(line.text.matchAll(word), (match) => match.index ?? 0);
        for (const column of columns.length > 0 ? columns : [0]) {
            file.matches.push({
                lineContent: line.text,
                range: {
                    start: { byteOffset: 0, lineNumber: line.lineNumber, column: column + 1 },
                    end: { byteOffset: 0, lineNumber: line.lineNumber, column: column + 1 + symbolName.length },
                },
            });
            matchCount++;
        }
    }

    return {
        stats: { matchCount },
        files: Array.from(byPath.values()),
        repositoryInfo: [{
            id: repo.id,
            codeHostType: repo.external_codeHostType,
            name: repo.name,
            displayName: repo.displayName ?? undefined,
            webUrl: repo.webUrl ?? undefined,
        }],
        isUnindexed: true,
        ...(isApproximate ? { isApproximate } : {}),
    };
};
