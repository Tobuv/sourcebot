import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

vi.mock('server-only', () => ({ default: vi.fn() }));
vi.mock('@sourcebot/shared', () => ({
    getRepoPath: () => ({ path: '/nonexistent' }),
    repoMetadataSchema: z.object({ indexedRevisions: z.array(z.string()).optional() }).passthrough(),
}));
vi.mock('@/middleware/withAuth', () => ({ withOptionalAuth: vi.fn() }));
vi.mock('@/middleware/sew', () => ({ sew: (fn: () => unknown) => fn() }));

import { listGitRefs } from './listBranchesApi';

let repoPath = '';
const commits: Record<string, string> = {};

beforeAll(() => {
    repoPath = mkdtempSync(join(tmpdir(), 'list-branches-'));
    const git = (args: string[], date?: string) => execFileSync('git', args, {
        cwd: repoPath,
        encoding: 'utf8',
        env: { ...process.env, ...(date ? { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : {}) },
    }).trim();
    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.email', 'test@example.invalid']);
    git(['config', 'user.name', 'Test']);
    const commit = (name: string, date: string) => {
        writeFileSync(join(repoPath, `${name}.txt`), `${name}\n`);
        git(['add', '-A']);
        git(['commit', '-q', '-m', `add ${name}`], date);
        commits[name] = git(['rev-parse', 'HEAD']);
    };
    commit('base', '2024-01-01T00:00:00Z');
    git(['tag', 'v1.0.0']);
    commit('fix', '2024-02-01T00:00:00Z');
    // Annotated tag: listed with the commit it points to.
    git(['tag', '-a', 'v1.1.0', '-m', 'release 1.1.0'], '2024-02-02T00:00:00Z');
    git(['checkout', '-q', '-b', 'release/1.x', 'v1.0.0']);
    commit('backport', '2024-03-01T00:00:00Z');
    git(['checkout', '-q', 'main']);
    commit('feature', '2024-04-01T00:00:00Z');
});

afterAll(() => {
    rmSync(repoPath, { recursive: true, force: true });
});

describe('listGitRefs', () => {
    test('lists branches and tags, default branch first then newest commit first', async () => {
        const { refs, totalCount } = await listGitRefs(repoPath, { indexedRefNames: new Set(['refs/tags/v1.1.0']) });
        expect(totalCount).toBe(4);
        expect(refs.map((ref) => ref.name)).toEqual(['main', 'release/1.x', 'v1.1.0', 'v1.0.0']);
        expect(refs[0]).toMatchObject({ type: 'branch', isDefault: true, isIndexed: true, commit: commits.feature, subject: 'add feature' });
        expect(refs[1]).toMatchObject({ refName: 'refs/heads/release/1.x', isDefault: false, isIndexed: false });
        // The annotated tag is peeled to its commit.
        expect(refs[2]).toMatchObject({ type: 'tag', commit: commits.fix, subject: 'add fix', isIndexed: true });
        expect(refs[2].date.startsWith('2024-02-01')).toBe(true);
    });

    test('filters by name: text or glob', async () => {
        expect((await listGitRefs(repoPath, { query: 'RELEASE' })).refs.map((ref) => ref.name)).toEqual(['release/1.x']);
        expect((await listGitRefs(repoPath, { query: 'v1.*' })).refs.map((ref) => ref.name)).toEqual(['v1.1.0', 'v1.0.0']);
    });

    test('lists only branches or only tags', async () => {
        expect((await listGitRefs(repoPath, { headsOnly: true })).refs.map((ref) => ref.name)).toEqual(['main', 'release/1.x']);
        expect((await listGitRefs(repoPath, { tagsOnly: true })).refs.map((ref) => ref.name)).toEqual(['v1.1.0', 'v1.0.0']);
    });

    test('lists the branches and tags containing a commit', async () => {
        const { refs } = await listGitRefs(repoPath, { containsCommit: commits.fix });
        expect(refs.map((ref) => ref.name)).toEqual(['main', 'v1.1.0']);
        const backport = await listGitRefs(repoPath, { containsCommit: commits.backport });
        expect(backport.refs.map((ref) => ref.name)).toEqual(['release/1.x']);
    });

    test('applies the limit after sorting and reports the total', async () => {
        const { refs, totalCount } = await listGitRefs(repoPath, { limit: 2 });
        expect(refs.map((ref) => ref.name)).toEqual(['main', 'release/1.x']);
        expect(totalCount).toBe(4);
    });

    test('nothing is indexed when the repository is not indexed', async () => {
        const { refs } = await listGitRefs(repoPath, { isRepoIndexed: false, indexedRefNames: new Set(['refs/tags/v1.1.0']) });
        expect(refs.every((ref) => !ref.isIndexed)).toBe(true);
    });
});
