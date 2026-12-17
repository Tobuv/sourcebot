import { getDiff, GetDiffResult } from '@/features/git';
import { getDiffRequestSchema } from '@/features/git/schemas';
import { isServiceError } from '@/lib/utils';
import description from './getDiff.txt';
import { formatDiffAsGitDiff } from './utils';
import { logger } from './logger';
import { Source, ToolDefinition } from './types';
import { CodeHostType } from '@sourcebot/db';
import { getRepoInfoByName } from '@/actions';

/** Most diff text read for the agent: it sees only the start of the output anyway. */
const MAX_TOOL_DIFF_CHARS = 256 * 1024;

export type GetDiffRepoInfo = {
    name: string;
    displayName: string;
    codeHostType: CodeHostType;
};

export type GetDiffMetadata = GetDiffResult & {
    repo: string;
    repoInfo: GetDiffRepoInfo;
    base: string;
    head: string;
};

export const getDiffDefinition: ToolDefinition<'get_diff', typeof getDiffRequestSchema.shape, GetDiffMetadata> = {
    name: 'get_diff',
    title: 'Get diff',
    isReadOnly: true,
    isIdempotent: true,
    description,
    inputSchema: getDiffRequestSchema,
    execute: async ({ repo, base, head, path }, _context) => {
        logger.debug('get_diff', { repo, base, head, path });

        const response = await getDiff({ repo, base, head, path, maxChars: MAX_TOOL_DIFF_CHARS });

        if (isServiceError(response)) {
            throw new Error(response.message);
        }

        const repoInfoResult = await getRepoInfoByName(repo);
        if (isServiceError(repoInfoResult) || !repoInfoResult) {
            throw new Error(`Repository "${repo}" not found.`);
        }
        const repoInfo: GetDiffRepoInfo = {
            name: repoInfoResult.name,
            displayName: repoInfoResult.displayName ?? repoInfoResult.name,
            codeHostType: repoInfoResult.codeHostType,
        };

        const gitDiffOutput = `${describeTruncatedDiff(response)}${formatDiffAsGitDiff(response)}`;

        const sources: Source[] = response.files.flatMap((file) => {
            // Deleted: only the base side exists.
            if (file.newPath === null) {
                return file.oldPath ? [{
                    type: 'file' as const,
                    repo: repoInfo.name,
                    path: file.oldPath,
                    name: file.oldPath.split('/').pop() ?? file.oldPath,
                    revision: base,
                }] : [];
            }

            // Renamed: emit both sides since they have distinct paths.
            if (file.oldPath && file.oldPath !== file.newPath) {
                return [
                    {
                        type: 'file' as const,
                        repo: repoInfo.name,
                        path: file.oldPath,
                        name: file.oldPath.split('/').pop() ?? file.oldPath,
                        revision: base,
                    },
                    {
                        type: 'file' as const,
                        repo: repoInfo.name,
                        path: file.newPath,
                        name: file.newPath.split('/').pop() ?? file.newPath,
                        revision: head,
                    },
                ];
            }

            // Added or modified: only the head side is citable.
            return [{
                type: 'file' as const,
                repo: repoInfo.name,
                path: file.newPath,
                name: file.newPath.split('/').pop() ?? file.newPath,
                revision: head,
            }];
        });

        return {
            output: gitDiffOutput,
            metadata: {
                ...response,
                repo,
                repoInfo,
                base,
                head,
            },
            sources,
        };
    },
};

/** Header of a diff that was too large to read in full. */
const describeTruncatedDiff = ({ files, isTruncated, stats }: GetDiffResult) => {
    if (!isTruncated) {
        return '';
    }
    const totals = stats
        ? ` (${stats.filesChanged} files changed, ${stats.insertions} insertions(+), ${stats.deletions} deletions(-))`
        : '';
    return `The diff is too large to show in full${totals}: showing only its first ${files.length} ${files.length === 1 ? 'file' : 'files'}, in path order. Pass \`path\` to see the changes of one directory or file.\n\n`;
};
