import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

vi.mock('server-only', () => ({ default: vi.fn() }));

import { gitGrep, gitGrepFiles, UnindexedSearchError } from './gitGrep';
import { listFilesAtCommit } from './listFiles';

let repoPath = '';
let commit = '';

const git = (...args: string[]) => execFileSync('git', args, { cwd: repoPath, encoding: 'utf8' }).trim();
const write = (path: string, content: string | Buffer) => {
    const file = join(repoPath, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
};

beforeAll(() => {
    repoPath = mkdtempSync(join(tmpdir(), 'unindexed-grep-'));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    write('README.md', 'nothing here\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'main');
    // The searched branch: the default branch knows nothing of it.
    git('checkout', '-q', '-b', 'feature/retry');
    write('src/retry.ts', 'export function retryPolicy() {\n  return { attempts: 3 };\n}\n// RetryPolicy (a+b)\n');
    write('src/client.tsx', 'import { retryPolicy } from "./retry";\nconst policy = retryPolicy();\n');
    write('src/other.go', 'func retryPolicyGo() {}\n');
    write('docs/retry.md', 'retryPolicy docs\n');
    write('bin/blob.bin', Buffer.from([0, 1, 2, 114, 101, 116, 114, 121, 80, 111, 108, 105, 99, 121, 0]));
    write('src/many.ts', Array.from({ length: 30 }, (_, i) => `retryPolicy(${i});`).join('\n') + '\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'retry');
    commit = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');
});

afterAll(() => {
    rmSync(repoPath, { recursive: true, force: true });
});

const grep = (options: Partial<Parameters<typeof gitGrep>[0]> = {}) => gitGrep({
    repoPath,
    commit,
    patterns: [{ pattern: 'retryPolicy', isRegex: false }],
    caseSensitive: true,
    maxMatches: 1000,
    timeoutMs: 10_000,
    ...options,
});

describe('gitGrep', () => {
    test('searches a commit that is not checked out, with line numbers', async () => {
        const result = await grep({ pathspecs: [':(glob)**/retry.ts'] });
        expect(result.files).toEqual([{
            path: 'src/retry.ts',
            language: 'TypeScript',
            lines: [{ lineNumber: 1, text: 'export function retryPolicy() {' }],
        }]);
        expect(result.truncated).toBe(false);
    });

    test('supports regular expressions and case-insensitive search', async () => {
        const result = await grep({ patterns: [{ pattern: 'retry\\w+\\(\\)', isRegex: true }], caseSensitive: false, pathspecs: [':(glob)src/retry.ts'] });
        expect(result.files[0].lines.map((line) => line.lineNumber)).toEqual([1]);
        const insensitive = await grep({ patterns: [{ pattern: 'retrypolicy \\(a', isRegex: true }], caseSensitive: false });
        expect(insensitive.files.map((file) => file.path)).toEqual(['src/retry.ts']);
    });

    test('escapes literal patterns mixed with regular expressions', async () => {
        const result = await grep({
            patterns: [{ pattern: '(a+b)', isRegex: false }, { pattern: 'attempts:\\s+\\d', isRegex: true }],
        });
        expect(result.files.map((file) => file.path)).toEqual(['src/retry.ts']);
        // Lines matching either term, in files containing both.
        expect(result.files[0].lines.map((line) => line.lineNumber)).toEqual([2, 4]);
    });

    test('excludes files containing a negated term', async () => {
        const result = await grep({ excludePatterns: [{ pattern: 'import', isRegex: false }], pathspecs: [':(glob)**/*.tsx', ':(glob)**/*.ts'] });
        expect(result.files.map((file) => file.path).sort()).toEqual(['src/many.ts', 'src/retry.ts']);
    });

    test('keeps only the files accepted by includePath and skips binary files', async () => {
        const result = await grep({ includePath: (path) => path.startsWith('src/') && !path.endsWith('many.ts') });
        expect(result.files.map((file) => file.path).sort()).toEqual(['src/client.tsx', 'src/other.go', 'src/retry.ts']);
        const all = await grep();
        expect(all.files.some((file) => file.path.startsWith('bin/'))).toBe(false);
    });

    test('stops at maxMatches and reports the truncation', async () => {
        const result = await grep({ pathspecs: ['src/many.ts'], maxMatches: 10 });
        expect(result.matchCount).toBe(10);
        expect(result.truncated).toBe(true);
    });

    test('matches whole words only with wordMatch', async () => {
        const result = await grep({ wordMatch: true });
        expect(result.files.map((file) => file.path)).not.toContain('src/other.go');
    });

    test('reports an invalid regular expression', async () => {
        await expect(grep({ patterns: [{ pattern: 'foo(', isRegex: true }] })).rejects.toThrow(UnindexedSearchError);
    });
});

describe('gitGrepFiles', () => {
    test('lists the files containing a word, at most maxFiles', async () => {
        const result = await gitGrepFiles({ repoPath, commit, pattern: { pattern: 'retryPolicy', isRegex: false }, caseSensitive: true, wordMatch: true, maxFiles: 2, timeoutMs: 10_000 });
        expect(result.paths).toHaveLength(2);
        expect(result.truncated).toBe(true);
    });
});

describe('listFilesAtCommit', () => {
    test('lists the files of a commit through a filter', async () => {
        const result = await listFilesAtCommit({ repoPath, commit, includePath: (path) => path.endsWith('.ts'), maxFiles: 100, timeoutMs: 10_000 });
        expect(result.paths.sort()).toEqual(['src/many.ts', 'src/retry.ts']);
        const limited = await listFilesAtCommit({ repoPath, commit, maxFiles: 2, timeoutMs: 10_000 });
        expect(limited.paths).toHaveLength(2);
        expect(limited.truncated).toBe(true);
    });
});
