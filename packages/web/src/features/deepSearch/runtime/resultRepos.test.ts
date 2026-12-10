import { describe, expect, test } from 'vitest';
import { collectResultRepos } from './resultRepos';
import { getLedgerRepos } from './ledger';

describe('collectResultRepos', () => {
    test('collects repositories from grep results across repositories', () => {
        const metadata = {
            files: [{ repo: 'github.com/a/one', path: 'x.go' }, { repo: 'github.com/b/two', path: 'y.go' }],
            repoInfoMap: { 'github.com/a/one': {}, 'github.com/c/three': {} },
        };
        expect(collectResultRepos(metadata).sort()).toEqual(['github.com/a/one', 'github.com/b/two', 'github.com/c/three']);
    });

    test('collects repository info, listed repositories and commit repositories', () => {
        expect(collectResultRepos({ repoInfo: { name: 'r1' }, inputRepo: { name: 'r2' } }).sort()).toEqual(['r1', 'r2']);
        expect(collectResultRepos({ repos: [{ name: 'r3' }, { name: 'r4' }] })).toEqual(['r3', 'r4']);
        expect(collectResultRepos({ repos: ['r5'], repo: 'r6' }).sort()).toEqual(['r5', 'r6']);
    });

    test('ignores missing or unrelated metadata', () => {
        expect(collectResultRepos(undefined)).toEqual([]);
        expect(collectResultRepos({ matchCount: 3, files: [null, { path: 'x' }] })).toEqual([]);
    });
});

describe('getLedgerRepos', () => {
    test('includes files read, searched repositories and repositories in search results', () => {
        const repos = getLedgerRepos([
            { type: 'search', tool: 'grep', query: 'foo', resultRepos: ['r1', 'r2'] },
            { type: 'search', tool: 'list_tree', query: '/', repo: 'r3' },
            { type: 'file', repo: 'r1', path: 'a.ts', revision: 'HEAD', name: 'a.ts' },
            { type: 'file', repo: 'r4', path: 'b.ts', revision: 'HEAD', name: 'b.ts' },
        ]);
        expect(repos.sort()).toEqual(['r1', 'r2', 'r3', 'r4']);
    });
});
