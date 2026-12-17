import { describe, expect, test, vi } from 'vitest';

vi.mock('server-only', () => ({ default: vi.fn() }));

import { parseQuerySyntaxIntoIR } from '../parser';
import { matchesPathFilters, matchesRepoFilters, toUnindexedQuery, UnsupportedQueryError } from './queryTranslator';
import type { PrismaClient } from '@sourcebot/db';

const prisma = {
    searchContext: {
        findUnique: vi.fn().mockResolvedValue({ repos: [{ name: 'github.com/acme/api' }, { name: 'github.com/acme/web' }] }),
    },
} as unknown as PrismaClient;

const translate = async (query: string, { regex = true, caseSensitive = false } = {}) => toUnindexedQuery(
    await parseQuerySyntaxIntoIR({ query, options: { isRegexEnabled: regex, isCaseSensitivityEnabled: caseSensitive }, prisma }),
    { caseSensitive },
);

describe('toUnindexedQuery', () => {
    test('collects content terms, negated terms and filters', async () => {
        const query = await translate('retry\\w+ -content:deprecated file:\\.ts$ -file:test lang:TypeScript repo:acme rev:release/2.3');
        expect(query.patterns).toEqual([{ pattern: 'retry\\w+', isRegex: true }]);
        expect(query.excludePatterns).toEqual([{ pattern: 'deprecated', isRegex: true }]);
        expect(query.pathPatterns.map(({ regex, negate }) => [regex.source, negate])).toEqual([['\\.ts$', false], ['test', true]]);
        expect(query.languages).toEqual(['TypeScript']);
        expect(query.repoPatterns.map(({ regex }) => regex.source)).toEqual(['acme']);
        expect(query.revision).toBe('release/2.3');
    });

    test('keeps literal terms literal', async () => {
        const query = await translate('foo(bar', { regex: false });
        expect(query.patterns).toEqual([{ pattern: 'foo(bar', isRegex: false }]);
    });

    test('expands search contexts and reposet: into repository sets', async () => {
        const query = await translate('retry context:backend');
        expect(matchesRepoFilters(query, 'github.com/acme/api')).toBe(true);
        expect(matchesRepoFilters(query, 'github.com/acme/other')).toBe(false);
    });

    test('rejects what git grep cannot do', async () => {
        await expect(translate('foo or bar')).rejects.toThrow(UnsupportedQueryError);
        await expect(translate('sym:Retry')).rejects.toThrow(/sym:/);
        await expect(translate('foo archived:no')).rejects.toThrow(UnsupportedQueryError);
        await expect(translate('foo rev:a rev:b')).rejects.toThrow(/More than one rev:/);
        await expect(translate('foo file:(')).rejects.toThrow(/Invalid file: regular expression/);
    });
});

describe('matchesPathFilters', () => {
    test('applies file:, -file: and lang:', async () => {
        const query = await translate('retry file:^src/ -file:_test lang:go');
        expect(matchesPathFilters(query, 'src/retry.go')).toBe(true);
        expect(matchesPathFilters(query, 'src/retry_test.go')).toBe(false);
        expect(matchesPathFilters(query, 'lib/retry.go')).toBe(false);
        expect(matchesPathFilters(query, 'src/retry.ts')).toBe(false);
    });

    test('is case-insensitive unless asked otherwise', async () => {
        expect(matchesPathFilters(await translate('x file:readme'), 'README.md')).toBe(true);
        expect(matchesPathFilters(await translate('x file:readme', { caseSensitive: true }), 'README.md')).toBe(false);
    });
});
