export const RECORD_SEPARATOR = '\x1e';
export const FIELD_SEPARATOR = '\x1f';
export const HEADER_END = '\x1d';

/**
 * `git log --format` producing one record per commit, parsed by parseLogOutput.
 * With `--name-only`, the changed files follow the header end marker.
 */
export const LOG_FORMAT = '%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%b%x1d';

export type ParsedCommit = {
    hash: string;
    parents: string[];
    authorName: string;
    authorEmail: string;
    date: string;
    subject: string;
    body: string;
    /** Changed files (only with `--name-only`). */
    files: string[];
};

export const parseLogOutput = (output: string): ParsedCommit[] => {
    return output
        .split(RECORD_SEPARATOR)
        .filter((record) => record.trim().length > 0)
        .flatMap((record) => {
            const endIndex = record.indexOf(HEADER_END);
            const header = endIndex === -1 ? record : record.slice(0, endIndex);
            const filesPart = endIndex === -1 ? '' : record.slice(endIndex + 1);
            const [hash, parents, authorName, authorEmail, date, subject, ...rest] = header.split(FIELD_SEPARATOR);
            if (!hash || !/^[0-9a-f]{7,64}$/.test(hash.trim())) {
                return [];
            }
            return [{
                hash: hash.trim(),
                parents: (parents ?? '').split(' ').filter(Boolean),
                authorName: authorName ?? '',
                authorEmail: authorEmail ?? '',
                date: date ?? '',
                subject: subject ?? '',
                body: rest.join(FIELD_SEPARATOR).trim(),
                files: filesPart.split('\n').map((line) => line.trim()).filter(Boolean),
            }];
        });
}

export type DiffLine = {
    file: string;
    type: 'added' | 'removed';
    /** Line number in the new file (added) or the old file (removed). */
    line: number;
    text: string;
};

/** Changed lines of a `git show --unified=0` diff, up to `maxLines`. */
export const parseDiffLines = (diff: string, { maxLines = 50_000 }: { maxLines?: number } = {}): DiffLine[] => {
    const lines: DiffLine[] = [];
    let file = '';
    let oldLine = 0;
    let newLine = 0;

    for (const line of diff.split('\n')) {
        if (lines.length >= maxLines) {
            break;
        }
        if (line.startsWith('diff --git ')) {
            // Fallback for binary files or renames without ---/+++ lines.
            const name = / b\/(.+)$/.exec(line);
            file = name ? name[1] : file;
            continue;
        }
        if (line.startsWith('+++ ')) {
            const name = line.slice(4);
            if (name !== '/dev/null') {
                file = name.replace(/^b\//, '');
            }
            continue;
        }
        if (line.startsWith('--- ')) {
            const name = line.slice(4);
            if (name !== '/dev/null') {
                file = name.replace(/^a\//, '');
            }
            continue;
        }
        const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        if (hunk) {
            oldLine = Number(hunk[1]);
            newLine = Number(hunk[2]);
            continue;
        }
        if (line.startsWith('+')) {
            lines.push({ file, type: 'added', line: newLine++, text: line.slice(1) });
        } else if (line.startsWith('-')) {
            lines.push({ file, type: 'removed', line: oldLine++, text: line.slice(1) });
        }
    }
    return lines;
}

const MAX_MATCH_TEXT_LENGTH = 300;

export const truncateLine = (text: string) =>
    text.length > MAX_MATCH_TEXT_LENGTH ? `${text.slice(0, MAX_MATCH_TEXT_LENGTH)}…` : text;

/**
 * Compiles a user-supplied regex. Git (POSIX ERE) and JavaScript regexes mostly
 * agree; patterns JavaScript can't parse fall back to a plain substring match.
 */
export const createMatcher = (pattern: string, { caseSensitive = false }: { caseSensitive?: boolean } = {}): ((text: string) => boolean) => {
    try {
        const regex = new RegExp(pattern, caseSensitive ? '' : 'i');
        return (text) => regex.test(text);
    } catch {
        if (caseSensitive) {
            return (text) => text.includes(pattern);
        }
        const needle = pattern.toLowerCase();
        return (text) => text.toLowerCase().includes(needle);
    }
}
