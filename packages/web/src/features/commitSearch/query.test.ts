import { describe, expect, test } from 'vitest';
import { CommitQueryError, getCommitSearchType, parseCommitQuery } from './query';

describe('getCommitSearchType', () => {
    test.each([
        ['type:commit fix', 'commit'],
        ['type:diff retry', 'diff'],
        ['retry type:DIFF repo:foo', 'diff'],
        ['(type:commit fix)', 'commit'],
        ['type:file foo', undefined],
        ['foo bar', undefined],
    ])('%s -> %s', (query, expected) => {
        expect(getCommitSearchType(query)).toBe(expected);
    });
});

describe('parseCommitQuery', () => {
    test('type:commit terms search the message, literally by default', () => {
        expect(parseCommitQuery('type:commit fix time.out')).toMatchObject({
            type: 'commit',
            messagePatterns: ['fix', 'time\\.out'],
            diffPatterns: [],
            caseSensitive: false,
        });
    });

    test('type:diff terms search changed lines; regex mode keeps patterns', () => {
        expect(parseCommitQuery('type:diff dial[A-Z]\\w+ "a b"', { isRegexEnabled: true, isCaseSensitivityEnabled: true })).toMatchObject({
            type: 'diff',
            diffPatterns: ['dial[A-Z]\\w+', 'a b'],
            messagePatterns: [],
            caseSensitive: true,
        });
    });

    test('filters', () => {
        expect(parseCommitQuery('type:diff retry author:alice -author:bot msg:fix after:"2 weeks ago" before:2025-06-01 repo:kubevpn -repo:fork file:\\.go$ -file:_test rev:dev reposet:a,b context:web')).toEqual({
            type: 'diff',
            messagePatterns: ['fix'],
            diffPatterns: ['retry'],
            authorPatterns: ['alice'],
            excludeAuthorPatterns: ['bot'],
            repoPatterns: ['kubevpn'],
            excludeRepoPatterns: ['fork'],
            repoSets: [['a', 'b']],
            contextNames: ['web'],
            filePatterns: ['\\.go$'],
            excludeFilePatterns: ['_test'],
            since: '2 weeks ago',
            until: '2025-06-01',
            ref: 'dev',
            caseSensitive: false,
        });
    });

    test('since:/until: aliases and author-only queries', () => {
        expect(parseCommitQuery('type:commit author:alice since:2025-01-01 until:2025-02-01')).toMatchObject({
            authorPatterns: ['alice'],
            since: '2025-01-01',
            until: '2025-02-01',
            messagePatterns: [],
        });
    });

    test.each([
        ['type:commit', /search term/],
        ['type:diff', /search term/],
        ['fix author:alice', /type:commit or type:diff/],
        ['type:commit type:diff fix', /only have one/],
        ['type:symbol foo', /Unsupported type/],
        ['type:diff foo or bar', /"or" is not supported/],
        ['type:diff foo lang:Go', /"lang:" is not supported/],
        ['type:diff foo -(file:a or file:b)', /Negated groups/],
        ['type:diff foo -msg:wip', /"-msg:" is not supported/],
    ])('rejects %s', (query, message) => {
        expect(() => parseCommitQuery(query)).toThrow(CommitQueryError);
        expect(() => parseCommitQuery(query)).toThrow(message);
    });
});

describe('parseCommitQuery rev:*', () => {
    test('rev:* searches every branch and tag', () => {
        const query = parseCommitQuery('type:diff foo rev:*');
        expect(query.allBranches).toBe(true);
        expect(query.ref).toBeUndefined();
    });

    test('a later rev: replaces rev:*', () => {
        const query = parseCommitQuery('type:diff foo rev:* rev:dev');
        expect(query.allBranches).toBeUndefined();
        expect(query.ref).toBe('dev');
    });
});
