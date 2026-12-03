import type { z } from 'zod';
import type { getDiffResponseSchema } from '@/features/git/schemas';

type DiffResult = z.infer<typeof getDiffResponseSchema>;

export function formatDiffAsGitDiff(result: DiffResult): string {
    let output = '';

    for (const file of result.files) {
        output += file.oldPath ? `--- a/${file.oldPath}\n` : `--- /dev/null\n`;
        output += file.newPath ? `+++ b/${file.newPath}\n` : `+++ /dev/null\n`;

        for (const hunk of file.hunks) {
            const oldStart = hunk.oldRange.start;
            const oldLines = hunk.oldRange.lines;
            const newStart = hunk.newRange.start;
            const newLines = hunk.newRange.lines;

            output += `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`;
            if (hunk.heading) {
                output += ` ${hunk.heading}`;
            }
            output += '\n';

            output += hunk.body;
            if (!hunk.body.endsWith('\n')) {
                output += '\n';
            }
        }
    }

    return output;
}

/**
 * Describes which repositories are (not) represented in a truncated result so that
 * the model knows what it hasn't seen yet, instead of treating the shown matches as
 * the complete picture.
 */
export const getTruncationMessage = ({
    shownRepos,
    scopeRepos,
}: {
    /** Repositories that have at least one match in the returned results. */
    shownRepos: string[];
    /** Repositories that were searched, when known (e.g. the selected repositories). */
    scopeRepos?: string[];
}): string => {
    const lines = [
        `(Results truncated: only the first matches are shown. The results above include ${shownRepos.length} ${shownRepos.length === 1 ? 'repository' : 'repositories'}: ${shownRepos.join(', ')}.`,
    ];
    if (scopeRepos && scopeRepos.length > 0) {
        const shown = new Set(shownRepos);
        const notShown = scopeRepos.filter((repo) => !shown.has(repo));
        if (notShown.length > 0) {
            lines.push(`Matches in these searched repositories may not be shown: ${notShown.join(', ')}.`);
        }
    }
    lines.push('Do not treat these results as complete. Use `groupByRepo: true` to get the match count of every repository, then search each repository with the `repo` parameter (narrowing by path, include or pattern if still truncated).)');
    return lines.join('\n');
}
