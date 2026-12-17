import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ repoPath: '' }));

vi.mock('server-only', () => ({ default: vi.fn() }));
vi.mock('@sourcebot/shared', () => ({
    env: { UNINDEXED_SEARCH_REPO_TIMEOUT_MS: 20_000, AUTH_URL: 'http://localhost:3000' },
    getRepoPath: () => ({ path: mocks.repoPath }),
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/app/(app)/browse/hooks/utils', () => ({
    getBrowsePath: ({ repoName, path, revisionName }: { repoName: string, path: string, revisionName?: string }) =>
        `/browse/${repoName}@${revisionName ?? 'HEAD'}/-/blob/${path}`,
}));

import type { Repo } from '@sourcebot/db';
import { findCtagsCommand } from './ctags';
import { findSymbolsAtCommit } from './symbols';

let commit = '';
const repo = { id: 7, name: 'github.com/acme/app', displayName: 'acme/app', external_codeHostType: 'github', webUrl: null } as unknown as Repo;

beforeAll(() => {
    mocks.repoPath = mkdtempSync(join(tmpdir(), 'unindexed-symbols-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: mocks.repoPath, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    mkdirSync(join(mocks.repoPath, 'pkg'));
    writeFileSync(join(mocks.repoPath, 'pkg/retry.go'), [
        'package pkg',
        '',
        '// RetryPolicy decides how often to retry.',
        'type RetryPolicy struct {',
        '\tMax int',
        '}',
        '',
        'func NewRetryPolicy() RetryPolicy { return RetryPolicy{Max: 3} }',
        '',
    ].join('\n'));
    writeFileSync(join(mocks.repoPath, 'main.go'), [
        'package main',
        '',
        'var p = pkg.NewRetryPolicy()',
        'var q pkg.RetryPolicyOptions',
        '',
    ].join('\n'));
    writeFileSync(join(mocks.repoPath, 'notes.md'), 'The RetryPolicy is documented here.\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'retry');
    commit = git('rev-parse', 'HEAD');
});

afterAll(() => {
    rmSync(mocks.repoPath, { recursive: true, force: true });
});

describe('findSymbolsAtCommit', async () => {
    const hasCtags = !!(await findCtagsCommand());

    test('references are whole-word matches with their columns', async () => {
        const response = await findSymbolsAtCommit({
            repo, commit, ref: 'feature/x', symbolName: 'RetryPolicy', kind: 'references', maxMatches: 100,
        });
        expect(response.isUnindexed).toBe(true);
        const files = Object.fromEntries(response.files.map((file) => [file.fileName, file]));
        // `RetryPolicyOptions` is not a reference.
        expect(Object.keys(files).sort()).toEqual(['notes.md', 'pkg/retry.go']);
        const lines = files['pkg/retry.go'].matches.map((match) => [match.range.start.lineNumber, match.range.start.column]);
        expect(lines).toEqual([[3, 4], [4, 6], [8, 23], [8, 44]]);
        expect(files['pkg/retry.go'].webUrl).toBe('http://localhost:3000/browse/github.com/acme/app@feature/x/-/blob/pkg/retry.go');
        expect(response.stats.matchCount).toBe(5);
        expect(response.repositoryInfo[0]).toMatchObject({ id: 7, name: 'github.com/acme/app' });
    });

    test('the language filter keeps matching files only', async () => {
        const response = await findSymbolsAtCommit({
            repo, commit, ref: 'feature/x', symbolName: 'RetryPolicy', kind: 'references', language: 'Go', maxMatches: 100,
        });
        expect(response.files.map((file) => file.fileName)).toEqual(['pkg/retry.go']);
    });

    test.skipIf(!hasCtags)('definitions come from ctags', async () => {
        const response = await findSymbolsAtCommit({
            repo, commit, ref: 'feature/x', symbolName: 'RetryPolicy', kind: 'definitions', maxMatches: 100,
        });
        expect(response.isApproximate).toBeUndefined();
        expect(response.files.map((file) => [file.fileName, file.matches.map((match) => match.range.start.lineNumber)]))
            .toEqual([['pkg/retry.go', [4]]]);
    });
});
