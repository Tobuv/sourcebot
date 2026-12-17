import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

const mocks = vi.hoisted(() => ({
    paths: new Map<number, string>(),
    repos: [] as Record<string, unknown>[],
    getRepos: vi.fn(),
}));

vi.mock('server-only', () => ({ default: vi.fn() }));
vi.mock('@sourcebot/shared', () => ({
    env: { UNINDEXED_SEARCH_MAX_REPOS: 20, UNINDEXED_SEARCH_REPO_TIMEOUT_MS: 20_000, UNINDEXED_SEARCH_CONCURRENCY: 4 },
    getRepoPath: (repo: { id: number }) => ({ path: mocks.paths.get(repo.id) ?? '/nonexistent' }),
    repoMetadataSchema: z.object({ indexedRevisions: z.array(z.string()).optional() }).passthrough(),
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/actions', () => ({ getRepos: mocks.getRepos }));
vi.mock('@/middleware/withAuth', () => ({
    withOptionalAuth: (fn: (args: unknown) => unknown) => fn({
        org: { id: 1 },
        prisma: {
            repo: {
                findMany: async ({ where }: { where: { name?: { in?: string[] } | string } }) => {
                    const names = typeof where.name === 'object' ? where.name.in : undefined;
                    return mocks.repos.filter((repo) => !names || names.includes(repo.name as string));
                },
            },
            searchContext: { findUnique: async () => null },
        },
    }),
}));

import { getQueryRevision, getTargetRepos, parseSearchQuery, runUnindexedPart } from './analysisRefSearch';

const created: string[] = [];

const createRepo = (id: number, name: string, { branch }: { branch: boolean }) => {
    const path = mkdtempSync(join(tmpdir(), 'analysis-ref-'));
    created.push(path);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: path, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    writeFileSync(join(path, 'retry.go'), 'package retry\n\nfunc Retry() {}\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'main');
    if (branch) {
        git('checkout', '-q', '-b', 'feature/x');
        writeFileSync(join(path, 'retry.go'), 'package retry\n\nfunc Retry() { backoff() }\n');
        writeFileSync(join(path, 'README.md'), 'backoff docs\n');
        git('add', '-A');
        git('commit', '-q', '-m', 'feature');
        git('checkout', '-q', 'main');
    }
    mocks.paths.set(id, path);
    mocks.repos.push({ id, name, defaultBranch: 'main', indexedAt: new Date(), metadata: { indexedRevisions: ['refs/heads/main'] } });
};

beforeAll(() => {
    createRepo(1, 'github.com/acme/app', { branch: true });
    createRepo(2, 'github.com/acme/lib', { branch: false });
});

afterAll(() => {
    created.forEach((path) => rmSync(path, { recursive: true, force: true }));
});

const parse = (query: string) => parseSearchQuery(query, { isRegexEnabled: true, isCaseSensitivityEnabled: false });

describe('getQueryRevision', () => {
    test('reads the rev: filter of the query', async () => {
        expect(getQueryRevision(await parse('backoff rev:feature/x'))).toBe('feature/x');
        expect(getQueryRevision(await parse('backoff'))).toBeUndefined();
        expect(getQueryRevision(await parse('backoff rev:*'))).toBeUndefined();
    });

    test('rejects two different revisions', async () => {
        expect(() => getQueryRevision({ and: { children: [{ branch: { pattern: 'a', exact: false } }, { branch: { pattern: 'b', exact: false } }] } }))
            .toThrow('more than one rev:');
    });
});

describe('getTargetRepos', () => {
    test('narrows the scope with the repository filters of the query', async () => {
        expect(await getTargetRepos(await parse('x repo:lib'), ['github.com/acme/app', 'github.com/acme/lib'])).toEqual(['github.com/acme/lib']);
        expect(await getTargetRepos(await parse('x -repo:lib'), ['github.com/acme/app', 'github.com/acme/lib'])).toEqual(['github.com/acme/app']);
        expect(await getTargetRepos(await parse('x'), ['github.com/acme/app'])).toEqual(['github.com/acme/app']);
    });

    test('without a scope: every repository matching the filter, or all of them (undefined)', async () => {
        mocks.getRepos.mockResolvedValue([{ repoName: 'github.com/acme/app' }, { repoName: 'github.com/acme/lib' }]);
        expect(await getTargetRepos(await parse('x repo:app'), [])).toEqual(['github.com/acme/app']);
        expect(await getTargetRepos(await parse('x'), [])).toBeUndefined();
    });
});

describe('runUnindexedPart', () => {
    test('searches the revision with git where it exists and reports where it does not', async () => {
        const ir = await parse('backoff file:\\.go$');
        const outcome = await runUnindexedPart({
            ir, ref: 'feature/x', targetRepos: ['github.com/acme/app', 'github.com/acme/lib'], caseSensitive: false, maxMatches: 100,
        });
        expect(outcome.indexedRepos).toEqual([]);
        expect(outcome.unindexed.files).toEqual([
            { repo: 'github.com/acme/app', path: 'retry.go', language: 'Go', matches: [{ line: 3, text: 'func Retry() { backoff() }' }] },
        ]);
        expect(outcome.unindexed.complete).toBe(true);
        expect(outcome.plan.missingRepos).toEqual(['github.com/acme/lib']);
        expect(outcome.notes.join(' ')).toContain('"feature/x" does not exist in: github.com/acme/lib');
    });

    test('lists the matching files of a query without content terms', async () => {
        const outcome = await runUnindexedPart({
            ir: await parse('file:README'), ref: 'feature/x', targetRepos: ['github.com/acme/app'], caseSensitive: false, maxMatches: 100,
        });
        expect(outcome.unindexed.files).toEqual([{ repo: 'github.com/acme/app', path: 'README.md', language: 'Markdown', matches: [] }]);
    });

    test('searches the default branch in the index', async () => {
        const outcome = await runUnindexedPart({
            ir: await parse('backoff'), ref: 'main', targetRepos: ['github.com/acme/app'], caseSensitive: false, maxMatches: 100,
        });
        expect(outcome.indexedRepos).toEqual(['github.com/acme/app']);
        expect(outcome.revisionFilter.defaultBranchRepos).toEqual(['github.com/acme/app']);
        expect(outcome.unindexed.files).toEqual([]);
    });

    test('explains what a live search cannot do', async () => {
        await expect(runUnindexedPart({
            ir: await parse('sym:Retry'), ref: 'feature/x', targetRepos: ['github.com/acme/app'], caseSensitive: false, maxMatches: 100,
        })).rejects.toThrow(/sym: is not supported.*not indexed in: github.com\/acme\/app/);
    });

    test('searches nothing when no repository matches', async () => {
        const outcome = await runUnindexedPart({
            ir: await parse('backoff'), ref: 'feature/x', targetRepos: [], caseSensitive: false, maxMatches: 100,
        });
        expect(outcome.plan.allRepos).toBe(false);
        expect(outcome.indexedRepos).toEqual([]);
        expect(outcome.unindexed.files).toEqual([]);
    });
});
