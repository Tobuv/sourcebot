import { describe, expect, it, vi } from "vitest";
import type { Repo } from "@sourcebot/db";
import { findAuthorCommitDate, findRecentlyCommittedRepos, getCachedRecentlyCommittedRepos, RECENT_REPOS_LIMIT } from "./recentRepos.server";

vi.mock('server-only', () => ({ default: vi.fn() }));
vi.mock('@sourcebot/shared', () => ({
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    getRepoPath: () => ({ path: '/nonexistent', isReadOnly: false }),
}));

const repo = (id: number, name: string) => ({ id, name, orgId: 1 }) as Repo;

describe('findRecentlyCommittedRepos', () => {
    it('orders repositories by the latest commit and skips the others', async () => {
        const dates: Record<string, string | undefined> = {
            a: '2026-11-01T10:00:00+08:00',
            b: undefined,
            c: '2026-12-01T10:00:00Z',
        };
        const lookup = vi.fn(async (r: Repo) => {
            if (r.name === 'broken') {
                throw new Error('not a git repository');
            }
            return dates[r.name];
        });

        const result = await findRecentlyCommittedRepos(
            [repo(1, 'a'), repo(2, 'b'), repo(3, 'broken'), repo(4, 'c')],
            'me@example.com',
            lookup,
        );

        expect(result).toEqual([
            { name: 'c', lastCommitAt: '2026-12-01T10:00:00Z' },
            { name: 'a', lastCommitAt: '2026-11-01T10:00:00+08:00' },
        ]);
        expect(lookup).toHaveBeenCalledWith(expect.objectContaining({ name: 'a' }), 'me@example.com');
    });

    it('returns at most the limit', async () => {
        const repos = Array.from({ length: RECENT_REPOS_LIMIT + 5 }, (_, i) => repo(i, `r${i}`));
        const result = await findRecentlyCommittedRepos(repos, 'me@example.com', async (r) => new Date(Date.UTC(2026, 0, 1 + r.id)).toISOString());
        expect(result).toHaveLength(RECENT_REPOS_LIMIT);
        expect(result[0].name).toBe(`r${RECENT_REPOS_LIMIT + 4}`);
    });
});

describe('getCachedRecentlyCommittedRepos', () => {
    it('reuses the result for the same user and repositories', async () => {
        const repos = [repo(1, 'a')];
        const first = getCachedRecentlyCommittedRepos('1:u-cache', repos, 'me@example.com', 1_000);
        expect(getCachedRecentlyCommittedRepos('1:u-cache', repos, 'me@example.com', 2_000)).toBe(first);
        // A different set of visible repositories is not served from the cache.
        expect(getCachedRecentlyCommittedRepos('1:u-cache', [repo(2, 'b')], 'me@example.com', 2_000)).not.toBe(first);
        await first;
    });
});

describe('findAuthorCommitDate', () => {
    it('returns the latest commit of the author, ignoring case', () => {
        const output = 'other@example.com\t2026-12-02T00:00:00Z\nMe@Example.com\t2026-11-01T00:00:00Z\nme@example.com\t2026-10-01T00:00:00Z\n';
        expect(findAuthorCommitDate(output, 'me@example.com')).toBe('2026-11-01T00:00:00Z');
        expect(findAuthorCommitDate(output, 'nobody@example.com')).toBeUndefined();
        expect(findAuthorCommitDate('', 'me@example.com')).toBeUndefined();
    });
});
