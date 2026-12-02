import { describe, expect, test } from 'vitest';
import { createMatcher, parseDiffLines, parseLogOutput, truncateLine } from './parse';

describe('parseLogOutput', () => {
    test('parses records, including multi-line bodies, merges and --name-only files', () => {
        const output = [
            '\x1eaaaaaaa1111111111111111111111111111111111\x1fbbbbbbb2222222222222222222222222222222222\x1fAlice\x1falice@example.com\x1f2026-11-30T10:00:00+08:00\x1ffix: tunnel leak\x1fLine one\nLine two\n\x1d\n\nsrc/tunnel.go\ndocs/a.md\n',
            '\x1eccccccc3333333333333333333333333333333333\x1fddddddd4444444444444444444444444444444444 eeeeeee5555555555555555555555555555555555\x1fBob\x1fbob@example.com\x1f2026-11-29T09:00:00Z\x1fMerge branch dev\x1f\x1d\n',
        ].join('');
        expect(parseLogOutput(output)).toEqual([
            {
                hash: 'aaaaaaa1111111111111111111111111111111111',
                parents: ['bbbbbbb2222222222222222222222222222222222'],
                authorName: 'Alice',
                authorEmail: 'alice@example.com',
                date: '2026-11-30T10:00:00+08:00',
                subject: 'fix: tunnel leak',
                body: 'Line one\nLine two',
                files: ['src/tunnel.go', 'docs/a.md'],
            },
            {
                hash: 'ccccccc3333333333333333333333333333333333',
                parents: ['ddddddd4444444444444444444444444444444444', 'eeeeeee5555555555555555555555555555555555'],
                authorName: 'Bob',
                authorEmail: 'bob@example.com',
                date: '2026-11-29T09:00:00Z',
                subject: 'Merge branch dev',
                body: '',
                files: [],
            },
        ]);
    });

    test('returns nothing for empty output', () => {
        expect(parseLogOutput('')).toEqual([]);
        expect(parseLogOutput('\n')).toEqual([]);
    });
});

describe('parseDiffLines', () => {
    const diff = [
        'diff --git a/src/tunnel.go b/src/tunnel.go',
        'index 111..222 100644',
        '--- a/src/tunnel.go',
        '+++ b/src/tunnel.go',
        '@@ -10,2 +10,3 @@ func open() {',
        '-\tconn := dial(addr)',
        '-\tdefer conn.Close()',
        '+\tconn, err := dialTunnel(addr)',
        '+\tif err != nil { return err }',
        '+\tdefer conn.Close()',
        '@@ -40 +41 @@',
        '-\tcloseTunnel(t)',
        '+\tt.Close()',
        'diff --git a/old.txt b/old.txt',
        'deleted file mode 100644',
        '--- a/old.txt',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-legacy TUNNEL config',
        'diff --git a/logo.png b/logo.png',
        'Binary files a/logo.png and b/logo.png differ',
    ].join('\n');

    test('returns changed lines with files and line numbers on both sides', () => {
        expect(parseDiffLines(diff)).toEqual([
            { file: 'src/tunnel.go', type: 'removed', line: 10, text: '\tconn := dial(addr)' },
            { file: 'src/tunnel.go', type: 'removed', line: 11, text: '\tdefer conn.Close()' },
            { file: 'src/tunnel.go', type: 'added', line: 10, text: '\tconn, err := dialTunnel(addr)' },
            { file: 'src/tunnel.go', type: 'added', line: 11, text: '\tif err != nil { return err }' },
            { file: 'src/tunnel.go', type: 'added', line: 12, text: '\tdefer conn.Close()' },
            { file: 'src/tunnel.go', type: 'removed', line: 40, text: '\tcloseTunnel(t)' },
            { file: 'src/tunnel.go', type: 'added', line: 41, text: '\tt.Close()' },
            { file: 'old.txt', type: 'removed', line: 1, text: 'legacy TUNNEL config' },
        ]);
    });

    test('caps the number of lines', () => {
        expect(parseDiffLines(diff, { maxLines: 2 })).toHaveLength(2);
    });

    test('truncates very long lines', () => {
        expect(truncateLine('x'.repeat(1000)).length).toBeLessThanOrEqual(301);
        expect(truncateLine('short')).toBe('short');
    });
});

describe('createMatcher', () => {
    test('is case-insensitive by default and supports regexes', () => {
        expect(createMatcher('dial[A-Z]\\w+')('conn := dialTunnel()')).toBe(true);
        expect(createMatcher('TUNNEL')('tunnel')).toBe(true);
    });

    test('can be case-sensitive', () => {
        expect(createMatcher('TUNNEL', { caseSensitive: true })('tunnel')).toBe(false);
        expect(createMatcher('Tunnel', { caseSensitive: true })('dialTunnel')).toBe(true);
    });

    test('falls back to a substring match for invalid regexes', () => {
        const isMatch = createMatcher('foo(');
        expect(isMatch('call foo(bar)')).toBe(true);
        expect(isMatch('foo')).toBe(false);
    });
});
