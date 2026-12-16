import { describe, expect, it, vi } from "vitest";
import { describeIncompleteSearch, searchAllRepos, type SearchBatchResult, type SearchMatchFile } from "./searchAll";

const file = (repo: string, matches = 1): SearchMatchFile => ({
    repo,
    path: 'a.ts',
    language: 'TypeScript',
    matches: Array.from({ length: matches }, (_, index) => ({ line: index + 1, text: 'x' })),
});

const result = (files: SearchMatchFile[], complete = true, total?: number): SearchBatchResult => {
    const matchCount = files.reduce((sum, f) => sum + f.matches.length, 0);
    return { files, matchCount, totalMatchCount: total ?? matchCount, complete };
};

const repos = Array.from({ length: 45 }, (_, index) => `repo-${index}`);

describe('searchAllRepos', () => {
    it('returns the first search when it is complete', async () => {
        const searchBatch = vi.fn().mockResolvedValue(result([file('repo-1'), file('repo-2')]));
        const listRepos = vi.fn();

        const all = await searchAllRepos({ listRepos, searchBatch, perCallLimit: 100, maxMatches: 1000 });

        expect(all).toMatchObject({ complete: true, matchCount: 2, searchedRepos: 2 });
        expect(searchBatch).toHaveBeenCalledTimes(1);
        expect(listRepos).not.toHaveBeenCalled();
    });

    it('searches per batch, then per repository, when results are incomplete', async () => {
        const searchBatch = vi.fn(async (batch: string[]) => {
            if (batch.length === 0) {
                return result([file('repo-0')], false, 500);
            }
            // The batch containing repo-3 is too large; repo-3 alone is still too large.
            if (batch.includes('repo-3')) {
                return batch.length > 1
                    ? result([file('repo-3', 100)], false, 300)
                    : result([file('repo-3', 100)], false, 250);
            }
            return result(batch.map((repo) => file(repo)));
        });

        const all = await searchAllRepos({ listRepos: async () => repos, searchBatch, perCallLimit: 100, maxMatches: 10_000, batchSize: 20 });

        expect(all.complete).toBe(false);
        expect(all.searchedRepos).toBe(45);
        expect(all.truncatedRepos).toEqual([{ repo: 'repo-3', returned: 100, total: 250 }]);
        // 44 repositories with one match each + the first 100 matches of repo-3.
        expect(all.matchCount).toBe(144);
        expect(new Set(all.files.map((f) => f.repo)).size).toBe(45);
        // 1 initial search, 3 batches, 20 repositories of the incomplete batch.
        expect(searchBatch).toHaveBeenCalledTimes(1 + 3 + 20);
    });

    it('reports repositories whose search fails', async () => {
        const searchBatch = vi.fn(async (batch: string[]) => {
            if (batch.length === 0) {
                return result([], false, 1000);
            }
            if (batch.includes('repo-7')) {
                throw new Error('shard unavailable');
            }
            return result(batch.map((repo) => file(repo)));
        });

        const all = await searchAllRepos({ listRepos: async () => repos.slice(0, 10), searchBatch, perCallLimit: 100, maxMatches: 10_000, batchSize: 5 });

        expect(all.complete).toBe(false);
        expect(all.failedRepos).toEqual([{ repo: 'repo-7', error: 'shard unavailable' }]);
        expect(all.matchCount).toBe(9);
        expect(describeIncompleteSearch(all)).toContain('1 repositories could not be searched (repo-7)');
    });

    it('stops at the match limit and says how many repositories were not searched', async () => {
        const searchBatch = vi.fn(async (batch: string[]) => batch.length === 0
            ? result([], false, 1000)
            : result(batch.map((repo) => file(repo, 10))));

        const all = await searchAllRepos({ listRepos: async () => repos, searchBatch, perCallLimit: 1000, maxMatches: 250, batchSize: 10, concurrency: 1 });

        expect(all.complete).toBe(false);
        expect(all.matchCount).toBe(250);
        expect(all.stoppedEarly).toContain('250');
        expect(all.notSearchedRepos).toBe(25);
        expect(describeIncompleteSearch(all)).toContain('25 repositories were not searched');
    });

    it('stops when the run is canceled', async () => {
        const controller = new AbortController();
        const searchBatch = vi.fn(async (batch: string[]) => {
            controller.abort();
            return batch.length === 0 ? result([], false, 1000) : result([]);
        });

        await expect(searchAllRepos({ listRepos: async () => repos, searchBatch, perCallLimit: 100, maxMatches: 1000, signal: controller.signal })).rejects.toThrow('Canceled');
    });
});
