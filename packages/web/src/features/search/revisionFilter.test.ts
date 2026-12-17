import { describe, expect, test } from 'vitest';
import type { QueryIR } from './ir';
import { applyRevisionFilter, indexedRevisionCandidates } from './revisionFilter';

const content: QueryIR = { substring: { pattern: 'retry', content: true }, query: 'substring' };

describe('indexedRevisionCandidates', () => {
    test('names a short ref as a branch or a tag, and keeps full refs', () => {
        expect(indexedRevisionCandidates('release/2.3')).toEqual(['refs/heads/release/2.3', 'refs/tags/release/2.3']);
        expect(indexedRevisionCandidates('refs/tags/v1')).toEqual(['refs/tags/v1']);
    });
});

describe('applyRevisionFilter', () => {
    test('matches the revision names exactly and replaces rev: filters', () => {
        const query: QueryIR = {
            and: { children: [content, { branch: { pattern: 'release', exact: false }, query: 'branch' }] },
            query: 'and',
        };
        expect(applyRevisionFilter(query, { revisions: ['refs/heads/release/2.3'] })).toEqual({
            and: {
                children: [
                    { and: { children: [content, { const: true, query: 'const' }] }, query: 'and' },
                    { or: { children: [{ branch: { pattern: 'refs/heads/release/2.3', exact: true }, query: 'branch' }] }, query: 'or' },
                ],
            },
            query: 'and',
        });
    });

    test('searches HEAD of the repositories whose default branch is the revision', () => {
        const filtered = applyRevisionFilter(content, { revisions: ['refs/heads/main'], defaultBranchRepos: ['github.com/acme/api'] });
        const alternatives = filtered.and!.children![1].or!.children!;
        expect(alternatives[1]).toEqual({
            and: {
                children: [
                    { repo_set: { set: { 'github.com/acme/api': true } }, query: 'repo_set' },
                    { branch: { pattern: 'HEAD', exact: true }, query: 'branch' },
                ],
            },
            query: 'and',
        });
    });

    test('matches nothing without a revision', () => {
        expect(applyRevisionFilter(content, { revisions: [] }).and!.children![1]).toEqual({ const: false, query: 'const' });
    });
});
