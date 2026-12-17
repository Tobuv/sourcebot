import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

const mocks = vi.hoisted(() => ({ repoPath: '' }));

vi.mock('server-only', () => ({ default: vi.fn() }));
vi.mock('@sourcebot/shared', () => ({
    getRepoPath: () => ({ path: mocks.repoPath }),
    repoMetadataSchema: z.object({ indexedRevisions: z.array(z.string()).optional() }).passthrough(),
}));

import { findIndexedRevision, isRevisionNameValid, resolveRepoRef } from './resolveRef';
import type { Repo } from '@sourcebot/db';

const git = (...args: string[]) => execFileSync('git', args, { cwd: mocks.repoPath, encoding: 'utf8' }).trim();

let featureCommit = '';

const repo = (indexedRevisions: string[], defaultBranch: string | null = 'main') => ({
    id: 1,
    name: 'github.com/acme/api',
    defaultBranch,
    metadata: { indexedRevisions },
}) as unknown as Repo;

beforeAll(() => {
    mocks.repoPath = mkdtempSync(join(tmpdir(), 'resolve-ref-'));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    writeFileSync(join(mocks.repoPath, 'a.txt'), 'main\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'main');
    git('tag', 'v1.0.0');
    git('checkout', '-q', '-b', 'feature/x');
    writeFileSync(join(mocks.repoPath, 'a.txt'), 'feature\n');
    git('commit', '-q', '-am', 'feature');
    featureCommit = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');
});

afterAll(() => {
    rmSync(mocks.repoPath, { recursive: true, force: true });
});

describe('isRevisionNameValid', () => {
    test('accepts branches, tags, commits and ancestry suffixes', () => {
        for (const ref of ['main', 'release/2.3', 'v1.0.0', 'refs/heads/main', 'a1b2c3d', 'main~2', 'v1.0^']) {
            expect(isRevisionNameValid(ref)).toBe(true);
        }
    });

    test('rejects options, ranges, tree paths and whitespace', () => {
        for (const ref of ['', '-x', '--output=/tmp/x', 'a..b', 'main:src', 'main@{1}', 'a b', 'a\nb', 'a\\b']) {
            expect(isRevisionNameValid(ref)).toBe(false);
        }
    });
});

describe('findIndexedRevision', () => {
    const indexed = ['refs/heads/main', 'refs/heads/release/2.3', 'refs/tags/v1.0.0'];

    test('finds a branch or a tag by its short or full name', () => {
        expect(findIndexedRevision(indexed, 'release/2.3')).toBe('refs/heads/release/2.3');
        expect(findIndexedRevision(indexed, 'v1.0.0')).toBe('refs/tags/v1.0.0');
        expect(findIndexedRevision(indexed, 'refs/heads/main')).toBe('refs/heads/main');
    });

    test('matches exact names only', () => {
        expect(findIndexedRevision(indexed, 'release')).toBeUndefined();
        expect(findIndexedRevision(indexed, 'release/2.3-hotfix')).toBeUndefined();
    });
});

describe('resolveRepoRef', () => {
    test('treats no revision, HEAD and the default branch as the default branch', async () => {
        const r = repo(['refs/heads/main']);
        expect(await resolveRepoRef(r, undefined)).toEqual({ kind: 'default' });
        expect(await resolveRepoRef(r, 'HEAD')).toEqual({ kind: 'default' });
        expect(await resolveRepoRef(r, 'main')).toEqual({ kind: 'default' });
        expect(await resolveRepoRef(repo(['refs/heads/main'], null), 'main')).toEqual({ kind: 'default' });
    });

    test('uses the index for indexed branches and tags', async () => {
        const r = repo(['refs/heads/main', 'refs/heads/feature/x', 'refs/tags/v1.0.0']);
        expect(await resolveRepoRef(r, 'feature/x')).toEqual({ kind: 'indexed', ref: 'feature/x', revision: 'refs/heads/feature/x' });
        expect(await resolveRepoRef(r, 'v1.0.0')).toEqual({ kind: 'indexed', ref: 'v1.0.0', revision: 'refs/tags/v1.0.0' });
    });

    test('resolves branches, tags and commits that are not indexed with git', async () => {
        const r = repo(['refs/heads/main']);
        expect(await resolveRepoRef(r, 'feature/x')).toEqual({ kind: 'unindexed', ref: 'feature/x', commit: featureCommit });
        expect(await resolveRepoRef(r, featureCommit.slice(0, 10))).toEqual({ kind: 'unindexed', ref: featureCommit.slice(0, 10), commit: featureCommit });
        const tag = await resolveRepoRef(r, 'v1.0.0');
        expect(tag.kind).toBe('unindexed');
    });

    test('reports revisions that do not exist', async () => {
        expect(await resolveRepoRef(repo(['refs/heads/main']), 'nope')).toEqual({ kind: 'missing', ref: 'nope' });
    });
});
