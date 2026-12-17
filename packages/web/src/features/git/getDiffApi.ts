import { sew } from "@/middleware/sew";
import { invalidGitRef, notFound, ServiceError, unexpectedError, unresolvedGitRef } from '@/lib/serviceError';
import { withOptionalAuth } from '@/middleware/withAuth';
import { getRepoPath } from '@sourcebot/shared';
import parseDiff from 'parse-diff';
import { streamGit } from './runGit';
import { isGitRefValid } from './utils';

/**
 * Most diff text (in characters of git's output) read for one diff. Larger
 * diffs are cut after the last whole file: reading and parsing them in full
 * can take gigabytes (e.g. a branch that deletes a vendored directory).
 */
export const MAX_DIFF_CHARS = 2 * 1024 * 1024;
const DIFF_TIMEOUT_MS = 60_000;
const DIFF_STATS_TIMEOUT_MS = 30_000;
// Git's messages are matched in English, whatever the server's locale.
const GIT_ENV = { LC_ALL: 'C' };

export interface HunkRange {
    start: number;
    lines: number;
}

export interface DiffHunk {
    oldRange: HunkRange;
    newRange: HunkRange;
    heading?: string;
    body: string;
}

export interface FileDiff {
    oldPath: string | null;
    newPath: string | null;
    hunks: DiffHunk[];
}

export interface DiffStats {
    filesChanged: number;
    insertions: number;
    deletions: number;
}

export interface GetDiffResult {
    files: FileDiff[];
    /**
     * The diff was larger than the size limit: `files` holds only its first
     * files (the only file is cut short when it alone exceeds the limit).
     */
    isTruncated?: boolean;
    /** Totals of the whole diff; set when it was truncated. */
    stats?: DiffStats;
}

type GetDiffRequest = {
    repo: string;
    base: string;
    head: string;
    path?: string;
    /** Most characters of diff text to read (default MAX_DIFF_CHARS). */
    maxChars?: number;
}

/** Totals of a diff from `git diff --numstat` (binary files count as changed files without lines). */
const getDiffStats = async (repoPath: string, args: string[]): Promise<DiffStats | undefined> => {
    const stats: DiffStats = { filesChanged: 0, insertions: 0, deletions: 0 };
    const result = await streamGit(repoPath, ['diff', '--numstat', ...args], {
        timeoutMs: DIFF_STATS_TIMEOUT_MS,
        env: GIT_ENV,
        onRecord: (line) => {
            const [insertions, deletions] = line.split('\t');
            if (insertions === undefined || deletions === undefined) {
                return;
            }
            stats.filesChanged++;
            stats.insertions += Number(insertions) || 0;
            stats.deletions += Number(deletions) || 0;
        },
    }).catch(() => undefined);
    return result && result.exitCode === 0 ? stats : undefined;
};

export const getDiff = async ({
    repo: repoName,
    base,
    head,
    path,
    maxChars = MAX_DIFF_CHARS,
}: GetDiffRequest): Promise<GetDiffResult | ServiceError> => sew(() =>
    withOptionalAuth(async ({ org, prisma }) => {
        if (!isGitRefValid(base)) {
            return invalidGitRef(base);
        }

        if (!isGitRefValid(head)) {
            return invalidGitRef(head);
        }

        const repo = await prisma.repo.findFirst({
            where: {
                name: repoName,
                orgId: org.id,
            },
        });

        if (!repo) {
            return notFound(`Repository "${repoName}" not found.`);
        }

        const { path: repoPath } = getRepoPath(repo);

        try {
            const revisionArgs: string[] = [base, head];
            // The `--` pathspec separator both restricts the diff to the path
            // and prevents anything path-shaped from being interpreted as a
            // flag or ref by git.
            if (path) {
                revisionArgs.push('--', path);
            }

            // Read the diff line by line and stop once it is larger than the limit.
            const lines: string[] = [];
            let chars = 0;
            let isTruncated = false;
            const result = await streamGit(repoPath, ['diff', ...revisionArgs], {
                timeoutMs: DIFF_TIMEOUT_MS,
                env: GIT_ENV,
                onRecord: (line) => {
                    chars += line.length + 1;
                    if (chars > maxChars) {
                        isTruncated = true;
                        return false;
                    }
                    lines.push(line);
                },
            });

            if (!isTruncated && !result.timedOut && result.exitCode !== 0) {
                const message = result.stderr || `git diff exited with code ${result.exitCode}`;
                if (message.includes('unknown revision') || message.includes('bad revision')) {
                    return unresolvedGitRef(`${base}..${head}`);
                }
                return unexpectedError(`Failed to compute diff for ${repoName}: ${message}`);
            }

            if (result.timedOut) {
                if (lines.length === 0) {
                    return unexpectedError(`Computing the diff for ${repoName} timed out.`);
                }
                isTruncated = true;
            }

            if (isTruncated) {
                // Keep whole files only: drop the file that was being read,
                // unless it is the only one.
                const lastFileStart = lines.findLastIndex((line) => line.startsWith('diff --git '));
                if (lastFileStart > 0) {
                    lines.length = lastFileStart;
                }
            }

            const files = parseDiff(lines.length > 0 ? `${lines.join('\n')}\n` : '');

            const nodes: FileDiff[] = files.map((file) => ({
                oldPath: file.from && file.from !== '/dev/null' ? file.from : null,
                newPath: file.to && file.to !== '/dev/null' ? file.to : null,
                hunks: file.chunks.map((chunk) => {
                    // chunk.content is the full @@ header line, e.g.:
                    // "@@ -7,6 +7,8 @@ some heading text"
                    // The heading is the optional text after the second @@.
                    const headingMatch = chunk.content.match(/^@@ .+ @@ (.+)$/);
                    const heading = headingMatch ? headingMatch[1].trim() : undefined;

                    return {
                        oldRange: { start: chunk.oldStart, lines: chunk.oldLines },
                        newRange: { start: chunk.newStart, lines: chunk.newLines },
                        heading,
                        body: chunk.changes.map((change) => change.content).join('\n'),
                    };
                }),
            }));

            if (!isTruncated) {
                return { files: nodes };
            }
            return {
                files: nodes,
                isTruncated,
                stats: await getDiffStats(repoPath, revisionArgs),
            };
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            return unexpectedError(`Failed to compute diff for ${repoName}: ${message}`);
        }
    }));
