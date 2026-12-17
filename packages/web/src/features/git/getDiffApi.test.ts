import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({ repoPath: '' }));

vi.mock('server-only', () => ({ default: vi.fn() }));
vi.mock('@sourcebot/shared', () => ({
    getRepoPath: () => ({ path: state.repoPath }),
}));
vi.mock('@/middleware/withAuth', () => ({
    withOptionalAuth: (fn: (context: unknown) => unknown) => fn({
        org: { id: 1 },
        prisma: { repo: { findFirst: async () => ({ id: 1, name: 'example/repo' }) } },
    }),
}));
vi.mock('@/middleware/sew', () => ({ sew: (fn: () => unknown) => fn() }));

import { getDiff, GetDiffResult } from './getDiffApi';
import { ServiceError } from '@/lib/serviceError';

const FILE_NAMES = ['f1.txt', 'f2.txt', 'f3.txt', 'f4.txt', 'f5.txt'];
const LINES_PER_FILE = 100;

const expectDiff = (result: GetDiffResult | ServiceError): GetDiffResult => {
    if ('errorCode' in result) {
        throw new Error(`Unexpected error: ${result.message}`);
    }
    return result;
};

beforeAll(() => {
    state.repoPath = mkdtempSync(join(tmpdir(), 'get-diff-'));
    const git = (args: string[]) => execFileSync('git', args, { cwd: state.repoPath, encoding: 'utf8' }).trim();
    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.email', 'test@example.invalid']);
    git(['config', 'user.name', 'Test']);
    writeFileSync(join(state.repoPath, 'README.md'), 'base\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'base']);
    git(['tag', 'base']);
    for (const name of FILE_NAMES) {
        const lines = Array.from({ length: LINES_PER_FILE }, (_, index) => `${name} line ${index + 1}`);
        writeFileSync(join(state.repoPath, name), `${lines.join('\n')}\n`);
    }
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'add files']);
    git(['tag', 'files']);
});

afterAll(() => {
    rmSync(state.repoPath, { recursive: true, force: true });
});

describe('getDiff', () => {
    test('returns the whole diff when it is small', async () => {
        const result = expectDiff(await getDiff({ repo: 'example/repo', base: 'base', head: 'files' }));
        expect(result.files.map((file) => file.newPath)).toEqual(FILE_NAMES);
        expect(result.isTruncated).toBeUndefined();
        expect(result.stats).toBeUndefined();
        expect(result.files[0].hunks[0].newRange).toEqual({ start: 1, lines: LINES_PER_FILE });
    });

    test('keeps only the first whole files of a diff larger than the limit, with the totals of the whole diff', async () => {
        const result = expectDiff(await getDiff({ repo: 'example/repo', base: 'base', head: 'files', maxChars: 5000 }));
        expect(result.isTruncated).toBe(true);
        expect(result.files.length).toBeGreaterThan(0);
        expect(result.files.length).toBeLessThan(FILE_NAMES.length);
        expect(result.files.map((file) => file.newPath)).toEqual(FILE_NAMES.slice(0, result.files.length));
        // Every file kept is complete.
        for (const file of result.files) {
            expect(file.hunks[0].body.split('\n')).toHaveLength(LINES_PER_FILE);
        }
        expect(result.stats).toEqual({ filesChanged: FILE_NAMES.length, insertions: FILE_NAMES.length * LINES_PER_FILE, deletions: 0 });
    });

    test('cuts a single file larger than the limit', async () => {
        const result = expectDiff(await getDiff({ repo: 'example/repo', base: 'base', head: 'files', path: 'f1.txt', maxChars: 600 }));
        expect(result.isTruncated).toBe(true);
        expect(result.files).toHaveLength(1);
        expect(result.files[0].newPath).toBe('f1.txt');
        expect(result.files[0].hunks[0].body.split('\n').length).toBeLessThan(LINES_PER_FILE);
        expect(result.stats).toEqual({ filesChanged: 1, insertions: LINES_PER_FILE, deletions: 0 });
    });

    test('reports a revision that does not exist, whatever the locale', async () => {
        const previous = { LANG: process.env.LANG, LANGUAGE: process.env.LANGUAGE };
        process.env.LANG = 'zh_CN.UTF-8';
        process.env.LANGUAGE = 'zh_CN';
        try {
            const result = await getDiff({ repo: 'example/repo', base: 'base', head: 'no-such-branch' });
            expect(result).toMatchObject({ errorCode: 'INVALID_GIT_REF', message: 'Git reference "base..no-such-branch" could not be resolved.' });
        } finally {
            for (const [key, value] of Object.entries(previous)) {
                if (value === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = value;
                }
            }
        }
    });
});
