import 'server-only';

import { streamGit } from "@/features/git/runGit";
import { GIT_LOCALE_ENV, UnindexedSearchError } from "./gitGrep";

export type ListFilesResult = {
    paths: string[];
    /** More files match than were returned. */
    truncated: boolean;
    timedOut: boolean;
    aborted: boolean;
};

/**
 * Lists the files of `commit` (`git ls-tree -r`) for which `includePath`
 * returns true, at most `maxFiles` of them.
 */
export const listFilesAtCommit = async ({
    repoPath,
    commit,
    includePath = () => true,
    maxFiles,
    timeoutMs,
    signal,
}: {
    repoPath: string;
    commit: string;
    includePath?: (path: string) => boolean;
    maxFiles: number;
    timeoutMs: number;
    signal?: AbortSignal;
}): Promise<ListFilesResult> => {
    const paths: string[] = [];
    let truncated = false;
    const result = await streamGit(repoPath, ['-c', 'core.quotePath=false', 'ls-tree', '-r', '--name-only', '-z', commit], {
        timeoutMs,
        signal,
        env: GIT_LOCALE_ENV,
        separator: '\0',
        onRecord: (path) => {
            if (!path || !includePath(path)) {
                return;
            }
            if (paths.length >= maxFiles) {
                truncated = true;
                return false;
            }
            paths.push(path);
        },
    });
    if (result.exitCode !== null && result.exitCode !== 0 && !result.stopped) {
        throw new UnindexedSearchError(result.stderr.replace(/^fatal:\s*/, '') || 'git ls-tree failed');
    }
    return { paths, truncated, timedOut: result.timedOut, aborted: result.aborted };
};
