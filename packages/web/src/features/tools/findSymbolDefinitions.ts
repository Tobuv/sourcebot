import { getRepoInfoByName } from "@/actions";
import { findSearchBasedSymbolDefinitions } from "@/features/codeNav/api";
import { isServiceError } from "@/lib/utils";
import { z } from "zod";
import description from "./findSymbolDefinitions.txt";
import { FindSymbolFile, FindSymbolRepoInfo } from "./findSymbolReferences";
import { logger } from "./logger";
import { Source, ToolDefinition } from "./types";


const MAX_LINE_LENGTH = 2000;
const MAX_LINE_SUFFIX = `... (line truncated to ${MAX_LINE_LENGTH} chars)`;

const findSymbolDefinitionsShape = {
    symbol: z.string().describe("The symbol to find definitions of"),
    repo: z.string().describe("The repository to scope the search to"),
    ref: z.string().describe("The branch, tag or commit SHA to search. Defaults to the default branch. On a revision that is not indexed the search runs live with git. Use list_branches to find the exact name.").optional(),
};


export type FindSymbolDefinitionsMetadata = {
    symbol: string;
    matchCount: number;
    fileCount: number;
    repoInfo: FindSymbolRepoInfo;
    files: FindSymbolFile[];
    /** The searched revision, when one was given. */
    ref?: string;
    /** The revision is not indexed: the search ran live with git. */
    isUnindexed?: boolean;
};

export const findSymbolDefinitionsDefinition: ToolDefinition<
    'find_symbol_definitions',
    typeof findSymbolDefinitionsShape,
    FindSymbolDefinitionsMetadata
> = {
    name: 'find_symbol_definitions',
    title: 'Find symbol definitions',
    isReadOnly: true,
    isIdempotent: true,
    description,
    inputSchema: z.object(findSymbolDefinitionsShape),
    execute: async ({ symbol, repo, ref: rawRef }, _context) => {
        const ref = rawRef?.trim() || undefined;
        logger.debug('find_symbol_definitions', { symbol, repo, ref });
        const revision = ref ?? "HEAD";

        const response = await findSearchBasedSymbolDefinitions({
            symbolName: symbol,
            revisionName: revision,
            repoName: repo,
        });

        if (isServiceError(response)) {
            throw new Error(response.message);
        }

        const matchCount = response.stats.matchCount;
        const fileCount = response.files.length;

        const repoInfoResult = await getRepoInfoByName(repo);
        if (isServiceError(repoInfoResult) || !repoInfoResult) {
            throw new Error(`Repository "${repo}" not found.`);
        }
        const repoInfo: FindSymbolRepoInfo = {
            name: repoInfoResult.name,
            displayName: repoInfoResult.displayName ?? repoInfoResult.name,
            codeHostType: repoInfoResult.codeHostType,
        };

        const metadata: FindSymbolDefinitionsMetadata = {
            symbol,
            matchCount,
            fileCount,
            repoInfo,
            files: response.files.map((file) => ({
                fileName: file.fileName,
                repo: file.repository,
                revision,
            })),
            ...(ref ? { ref, isUnindexed: response.isUnindexed ?? false } : {}),
        };

        const header: string[] = [];
        if (response.isUnindexed) {
            header.push(`Revision "${ref}" is not indexed in ${repo}: searched live with git${response.isApproximate
                ? ' (universal-ctags is not installed: these are lines that look like definitions)'
                : ''}.`, '');
        }

        if (fileCount === 0) {
            return {
                output: [...header, 'No definitions found'].join('\n'),
                metadata,
            };
        }

        const outputLines: string[] = [
            ...header,
            `Found ${matchCount} ${matchCount === 1 ? 'definition' : 'definitions'} in ${fileCount} ${fileCount === 1 ? 'file' : 'files'}`,
        ];

        for (const file of response.files) {
            outputLines.push('');
            outputLines.push(`[${file.repository}] ${file.fileName}:`);
            for (const { lineContent, range } of file.matches) {
                const lineNum = range.start.lineNumber;
                const trimmed = lineContent.trimEnd();
                const line = trimmed.length > MAX_LINE_LENGTH
                    ? trimmed.substring(0, MAX_LINE_LENGTH) + MAX_LINE_SUFFIX
                    : trimmed;
                outputLines.push(`  ${lineNum}: ${line}`);
            }
        }

        const sources: Source[] = metadata.files.map((file) => ({
            type: 'file' as const,
            repo: file.repo,
            path: file.fileName,
            name: file.fileName.split('/').pop() ?? file.fileName,
            revision: file.revision,
        }));

        return {
            output: outputLines.join('\n'),
            metadata,
            sources,
        };
    },
};
