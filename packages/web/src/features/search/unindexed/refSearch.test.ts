import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

const mocks = vi.hoisted(() => ({ paths: new Map<number, string>() }));

vi.mock('server-only', () => ({ default: vi.fn() }));
vi.mock('@sourcebot/shared', () => ({
    env: { UNINDEXED_SEARCH_MAX_REPOS: 2 },
    getRepoPath: (repo: { id: number }) => ({ path: mocks.paths.get(repo.id) ?? '/nonexistent' }),
    repoMetadataSchema: z.object({ indexedRevisions: z.array(z.string()).optional() }).passthrough(),
}));
vi.mock('@/middleware/withAuth', () => ({ withOptionalAuth: vi.fn() }));

import { describeRefSearch, mapWithConcurrency, planRefSearch } from './refSearch';
import type { Repo } from '@sourcebot/db';

let withBranch = '';
let withoutBranch = '';

const createRepo = (branch: boolean) => {
    const path = mkdtempSync(join(tmpdir(), 'ref-search-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: path, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    writeFileSync(join(path, 'a.txt'), 'a\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'a');
    if (branch) {
        git('branch', 'feature/x');
    }
    return path;
};

const repo = (id: number, name: string, indexedRevisions: string[], path?: string) => {
    if (path) {
        mocks.paths.set(id, path);
    }
    return { id, name, defaultBranch: 'main', indexedAt: new Date(), metadata: { indexedRevisions } } as unknown as Repo;
};

beforeAll(() => {
    withBranch = createRepo(true);
    withoutBranch = createRepo(false);
});

afterAll(() => {
    rmSync(withBranch, { recursive: true, force: true });
    rmSync(withoutBranch, { recursive: true, force: true });
});

describe('planRefSearch', () => {
    test('searches only the index when every repository is targeted', async () => {
        const plan = await planRefSearch({ repos: undefined, ref: 'feature/x' });
        expect(plan.allRepos).toBe(true);
        expect(plan.revisionFilter.revisions).toEqual(['refs/heads/feature/x', 'refs/tags/feature/x']);
        expect(plan.unindexed).toEqual([]);
    });

    test('splits the repositories between the index, git, missing and not searched', async () => {
        const plan = await planRefSearch({
            ref: 'feature/x',
            repos: [
                repo(1, 'indexed', ['refs/heads/main', 'refs/heads/feature/x']),
                repo(2, 'unindexed-a', ['refs/heads/main'], withBranch),
                repo(3, 'missing', ['refs/heads/main'], withoutBranch),
                repo(4, 'unindexed-b', ['refs/heads/main'], withBranch),
                repo(5, 'over-the-limit', ['refs/heads/main'], withBranch),
                repo(6, 'not-cloned', ['refs/heads/main']),
            ],
        });
        expect(plan.indexedRepos).toEqual(['indexed']);
        expect(plan.unindexed.map((target) => target.repo.name)).toEqual(['unindexed-a', 'unindexed-b']);
        expect(plan.unindexed[0].commit).toMatch(/^[0-9a-f]{40}$/);
        expect(plan.missingRepos).toEqual(['missing']);
        expect(plan.notSearchedRepos.sort()).toEqual(['not-cloned', 'over-the-limit']);

        const description = describeRefSearch(plan, { timedOutRepos: ['unindexed-b'] }).join('\n');
        expect(description).toContain('indexed in 1 repository');
        expect(description).toContain('searched live with git (slower): unindexed-a, unindexed-b');
        expect(description).toContain('"feature/x" does not exist in: missing');
        expect(description).toContain('Not searched');
        expect(description).toContain('timed out in: unindexed-b');
    });

    test('searches the default branch of a repository at HEAD', async () => {
        const plan = await planRefSearch({ ref: 'main', repos: [repo(1, 'api', ['refs/heads/main'])] });
        expect(plan.indexedRepos).toEqual(['api']);
        expect(plan.revisionFilter.defaultBranchRepos).toEqual(['api']);
    });
});

describe('mapWithConcurrency', () => {
    test('keeps the order of the items', async () => {
        expect(await mapWithConcurrency([3, 1, 2], 2, async (n) => {
            await new Promise((resolve) => setTimeout(resolve, n * 5));
            return n * 10;
        })).toEqual([30, 10, 20]);
    });
});
