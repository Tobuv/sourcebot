import { describe, expect, test } from 'vitest';
import {
    buildReportSchema,
    escapeCsvCell,
    estimateRemaining,
    formatBatchResultForAgent,
    getItemRef,
    getResultStats,
    MAX_INLINE_RESULTS,
    normalizeItems,
    parseDelimited,
    parseItemsFile,
    selectPilotIndices,
    toItemReport,
    toResultsCsv,
    toResultsJson,
    type ResultRow,
} from './items';
import { fanOutInputSchema, MAX_ITEM_DETAILS_CHARS, type FanOutOutputField } from './types';

const fields: FanOutOutputField[] = [
    { name: 'formula', description: 'How the metric is computed.' },
    { name: 'verdict', description: 'Same as the reference?', values: ['same', 'different', 'unclear'] },
];

const doneRow = (index: number, overrides: Partial<ResultRow> = {}): ResultRow => ({
    index,
    key: `github.com/acme/report-${index}`,
    repo: `github.com/acme/report-${index}`,
    input: { repo: `github.com/acme/report-${index}` },
    state: 'DONE',
    report: {
        outcome: 'answered',
        fields: { formula: 'sum(amount)', verdict: 'same' },
        evidence: [{ path: 'src/gmv.sql', startLine: 3, endLine: 9, verified: true }],
    },
    ...overrides,
});

describe('parseDelimited', () => {
    test('reads quoted fields with separators, line breaks and quotes', () => {
        const text = '﻿key,repo,note\r\na,"github.com/x/y","say ""hi"", then\nleave"\n\nb,github.com/x/z,\n';
        expect(parseDelimited(text, ',')).toEqual([
            ['key', 'repo', 'note'],
            ['a', 'github.com/x/y', 'say "hi", then\nleave'],
            ['b', 'github.com/x/z', ''],
        ]);
    });

    test('reads TSV and a last line without a line break', () => {
        expect(parseDelimited('key\trepo\na\tgithub.com/x/y', '\t')).toEqual([
            ['key', 'repo'],
            ['a', 'github.com/x/y'],
        ]);
    });
});

describe('parseItemsFile', () => {
    test('maps CSV rows to items by the header', () => {
        expect(parseItemsFile('repos.csv', 'repo, metric\ngithub.com/x/y,gmv\ngithub.com/x/z\n')).toEqual({
            items: [
                { repo: 'github.com/x/y', metric: 'gmv' },
                { repo: 'github.com/x/z', metric: '' },
            ],
        });
    });

    test('reads a JSON array or an object with items', () => {
        expect(parseItemsFile('a.json', '[{"repo":"r1"},"r2"]')).toEqual({ items: [{ repo: 'r1' }, { value: 'r2' }] });
        expect(parseItemsFile('a.JSON', '{"items":[{"repo":"r1"}]}')).toEqual({ items: [{ repo: 'r1' }] });
    });

    test('explains unusable files', () => {
        expect(parseItemsFile('a.json', '{oops')).toEqual({ error: expect.stringContaining('not valid JSON') });
        expect(parseItemsFile('a.json', '{"rows":[]}')).toEqual({ error: expect.stringContaining('JSON array') });
        expect(parseItemsFile('a.csv', 'repo\n')).toEqual({ error: expect.stringContaining('has no items') });
        expect(parseItemsFile('a.csv', 'repo,repo\nx,y\n')).toEqual({ error: expect.stringContaining('without duplicates') });
        expect(parseItemsFile('a.csv', 'repo,\nx,y\n')).toEqual({ error: expect.stringContaining('name every column') });
        expect(parseItemsFile('a.txt', 'x')).toEqual({ error: expect.stringContaining('not a CSV, TSV or JSON') });
    });
});

describe('normalizeItems', () => {
    test('keys items by their key field or position', () => {
        const result = normalizeItems([
            { repo: ' github.com/x/y ', metric: 'gmv' },
            { key: 'second', repo: 'github.com/x/z' },
            { key: 7, repo: 'github.com/x/w' },
        ], { requireRepo: true, maxItems: 10 });
        expect(result).toEqual({
            items: [
                { key: '1', repo: 'github.com/x/y', input: { repo: ' github.com/x/y ', metric: 'gmv' } },
                { key: 'second', repo: 'github.com/x/z', input: { key: 'second', repo: 'github.com/x/z' } },
                { key: '7', repo: 'github.com/x/w', input: { key: 7, repo: 'github.com/x/w' } },
            ],
        });
    });

    test('items without a repository are allowed when the sub-agents use no tools', () => {
        expect(normalizeItems([{ snippet: 'a + b' }], { requireRepo: false, maxItems: 10 })).toEqual({
            items: [{ key: '1', input: { snippet: 'a + b' } }],
        });
    });

    test('rejects invalid lists', () => {
        const options = { requireRepo: true, maxItems: 2 };
        expect(normalizeItems([], options)).toEqual({ error: 'The batch has no items.' });
        expect(normalizeItems([{ repo: 'a' }, { repo: 'b' }, { repo: 'c' }], options)).toEqual({ error: expect.stringContaining('at most 2') });
        expect(normalizeItems([{ key: 'x', repo: 'a' }, { key: 'x', repo: 'b' }], options)).toEqual({ error: expect.stringContaining('duplicated: x') });
        expect(normalizeItems([{ key: 'k'.repeat(201), repo: 'a' }], options)).toEqual({ error: expect.stringContaining('at most 200 characters') });
        expect(normalizeItems([{ key: 'x' }, { key: 'y', repo: '' }], options)).toEqual({ error: expect.stringContaining('missing for: x, y') });
        expect(normalizeItems([{ repo: 'a', code: 'x'.repeat(MAX_ITEM_DETAILS_CHARS) }], options)).toEqual({ error: expect.stringContaining('Give paths or names') });
    });
});

describe('selectPilotIndices', () => {
    test('spreads the pilot over the list', () => {
        expect(selectPilotIndices(100, 5)).toEqual([0, 25, 50, 74, 99]);
        expect(selectPilotIndices(12, 5)).toEqual([0, 3, 6, 8, 11]);
    });

    test('handles lists not longer than the pilot', () => {
        expect(selectPilotIndices(3, 5)).toEqual([0, 1, 2]);
        expect(selectPilotIndices(1, 5)).toEqual([0]);
        expect(selectPilotIndices(0, 5)).toEqual([]);
    });
});

describe('buildReportSchema', () => {
    const schema = buildReportSchema([
        ...fields,
        { name: 'count', description: 'How many.', type: 'number' },
        { name: 'cached', description: 'Whether cached.', type: 'boolean' },
    ]);

    test('accepts reports matching the output fields, with null for unknown values', () => {
        const report = {
            outcome: 'answered',
            fields: { formula: 'sum(amount)', verdict: 'different', count: 3, cached: null },
            evidence: [{ path: 'a.sql', startLine: 1, endLine: 2 }],
        };
        expect(schema.safeParse(report).success).toBe(true);
    });

    test('rejects values outside the allowed set or of the wrong type', () => {
        const base = { outcome: 'answered', evidence: [] };
        expect(schema.safeParse({ ...base, fields: { formula: 'x', verdict: 'maybe', count: 1, cached: true } }).success).toBe(false);
        expect(schema.safeParse({ ...base, fields: { formula: 'x', verdict: 'same', count: '1', cached: true } }).success).toBe(false);
        expect(schema.safeParse({ ...base, outcome: 'done', fields: { formula: 'x', verdict: 'same', count: 1, cached: true } }).success).toBe(false);
    });
});

describe('toItemReport', () => {
    test('marks evidence in files the sub-agent did not see as unverified', () => {
        const report = toItemReport({
            outcome: 'answered',
            fields: { formula: 'sum(amount)' },
            evidence: [{ path: '/src/a.sql', startLine: 1 }, { path: 'src/b.sql' }],
            notes: '',
        }, (path) => path === 'src/a.sql');
        expect(report).toEqual({
            outcome: 'answered',
            fields: { formula: 'sum(amount)' },
            evidence: [
                { path: 'src/a.sql', startLine: 1, verified: true },
                { path: 'src/b.sql', verified: false },
            ],
        });
    });
});

describe('results export', () => {
    test('escapes CSV cells and neutralizes formulas', () => {
        expect(escapeCsvCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
        expect(escapeCsvCell('@cmd')).toBe("'@cmd");
        expect(escapeCsvCell('-x')).toBe("'-x");
        expect(escapeCsvCell('-12.5')).toBe('-12.5');
        expect(escapeCsvCell('a,b')).toBe('"a,b"');
        expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
        expect(escapeCsvCell('plain')).toBe('plain');
    });

    test('writes one CSV row per item, with verified and unverified evidence apart', () => {
        const rows: ResultRow[] = [
            doneRow(0, {
                report: {
                    outcome: 'answered',
                    fields: { formula: 'sum(amount) - refunds', verdict: 'different' },
                    evidence: [
                        { path: 'src/gmv.sql', startLine: 3, endLine: 9, verified: true },
                        { path: 'src/old.sql', startLine: 5, endLine: 5, verified: false },
                    ],
                    notes: 'Excludes refunds, unlike the others.',
                },
            }),
            { index: 1, key: 'k2', repo: 'github.com/acme/b', input: {}, state: 'FAILED', error: 'Model error' },
            { index: 2, key: 'k3', input: {}, state: 'SKIPPED' },
        ];
        expect(toResultsCsv(fields, rows).split('\n')).toEqual([
            'key,repo,state,outcome,formula,verdict,evidence,unverified_evidence,notes,error',
            'github.com/acme/report-0,github.com/acme/report-0,done,answered,sum(amount) - refunds,different,src/gmv.sql:3-9,src/old.sql:5,"Excludes refunds, unlike the others.",',
            'k2,github.com/acme/b,failed,,,,,,,Model error',
            'k3,,skipped,,,,,,,',
            '',
        ]);
        const json = JSON.parse(toResultsJson(rows));
        expect(json[1]).toEqual({ key: 'k2', repo: 'github.com/acme/b', state: 'failed', outcome: null, fields: null, evidence: [], notes: null, error: 'Model error', input: {} });
    });

    test('counts outcomes and unverified evidence', () => {
        const stats = getResultStats([
            doneRow(0),
            doneRow(1, { report: { outcome: 'not_found', fields: {}, evidence: [{ path: 'x', verified: false }] } }),
            { state: 'FAILED' },
            { state: 'SKIPPED' },
            { state: 'PENDING' },
        ]);
        expect(stats).toEqual({
            done: 2,
            failed: 1,
            skipped: 2,
            outcomes: { answered: 1, not_found: 1, unclear: 0 },
            unverifiedEvidence: 1,
        });
    });
});

describe('formatBatchResultForAgent', () => {
    const artifacts = [{ id: 'a1', name: 'fanout-1.csv' }, { id: 'a2', name: 'fanout-1.json' }];

    test('lists the results of small batches', () => {
        const output = formatBatchResultForAgent({
            description: 'Check GMV',
            state: 'COMPLETED',
            rows: [doneRow(0), { index: 1, key: 'k2', repo: 'r2', input: {}, state: 'FAILED', error: 'boom' }],
            outputFields: fields,
            artifacts,
        });
        expect(output).toContain('finished: 2 items, 1 done, 1 failed');
        expect(output).toContain('- github.com/acme/report-0: answered; formula="sum(amount)"; verdict="same"; evidence: src/gmv.sql:3-9');
        expect(output).toContain('- k2 (r2): failed: boom');
        expect(output).toContain('fanout-1.csv (id a1)');
    });

    test('points to run_analysis for large batches and lists failures', () => {
        const rows = Array.from({ length: MAX_INLINE_RESULTS + 5 }, (_, index) => doneRow(index));
        rows[3] = { ...rows[3], state: 'FAILED', report: undefined, error: 'timeout' };
        const output = formatBatchResultForAgent({ description: 'Check GMV', state: 'COMPLETED', rows, outputFields: fields, artifacts, timedOut: true });
        expect(output).toContain('stopped at its time limit');
        expect(output).toContain('Failed items:');
        expect(output).toContain("sb.readArtifact('fanout-1.json')");
        expect(output).not.toContain('report-10: answered');
    });

    test('flags unverified evidence', () => {
        const output = formatBatchResultForAgent({
            description: 'Check GMV',
            state: 'COMPLETED',
            rows: [doneRow(0, { report: { outcome: 'answered', fields: {}, evidence: [{ path: 'x.sql', verified: false }] } })],
            outputFields: fields,
            artifacts,
        });
        expect(output).toContain('1 evidence locations are in files the sub-agents did not read');
        expect(output).toContain('unverified evidence (not read by the sub-agent): x.sql');
    });

    test('passes on the comment of a batch to adjust, with the pilot results', () => {
        const rows: ResultRow[] = [doneRow(0), { index: 1, key: 'k2', input: {}, state: 'SKIPPED' }];
        const output = formatBatchResultForAgent({
            description: 'Check GMV',
            state: 'DECLINED',
            decision: { action: 'adjust', comment: 'Also count refunds.', at: '2026-12-16T00:00:00.000Z' },
            rows,
            outputFields: fields,
            artifacts: [],
        });
        expect(output).toContain('asked for changes before running the remaining 1');
        expect(output).toContain('"Also count refunds."');
        expect(output).toContain('Call fan_out again');
        expect(output).toContain('Pilot results:\n- github.com/acme/report-0: answered');
    });

    test('tells the agent not to rerun a skipped or expired batch', () => {
        const rows: ResultRow[] = [doneRow(0), { index: 1, key: 'k2', input: {}, state: 'SKIPPED' }];
        const skipped = formatBatchResultForAgent({ description: 'Check GMV', state: 'DECLINED', decision: { action: 'skip', at: '' }, rows, outputFields: fields, artifacts: [] });
        expect(skipped).toContain('chose not to run the remaining 1');
        expect(skipped).toContain('Do not run this batch again');
        const expired = formatBatchResultForAgent({ description: 'Check GMV', state: 'DECLINED', decision: { action: 'expired', at: '' }, rows, outputFields: fields, artifacts: [] });
        expect(expired).toContain('Nobody approved');
        expect(formatBatchResultForAgent({ description: 'Check GMV', state: 'CANCELED', rows, outputFields: fields, artifacts: [] }))
            .toBe('The batch "Check GMV" was canceled.');
    });

    test('describes the decision on a batch reviewed before it ran', () => {
        const rows: ResultRow[] = [{ index: 0, key: 'k1', input: {}, state: 'SKIPPED' }, { index: 1, key: 'k2', input: {}, state: 'SKIPPED' }];
        const adjusted = formatBatchResultForAgent({
            description: 'Check GMV',
            state: 'DECLINED',
            decision: { action: 'adjust', comment: 'Only the reporting repos.', at: '' },
            rows,
            outputFields: fields,
            artifacts: [],
        });
        expect(adjusted).toContain('reviewed the batch "Check GMV" (2 items) before it ran and asked for changes before running it:');
        expect(adjusted).toContain('Call fan_out again with an adjusted task, output fields or items, unless');
        expect(adjusted).not.toContain('Pilot results');
        const skipped = formatBatchResultForAgent({ description: 'Check GMV', state: 'DECLINED', decision: { action: 'skip', at: '' }, rows, outputFields: fields, artifacts: [] });
        expect(skipped).toContain('before it ran and chose not to run it.');
        expect(skipped).toContain('say that the batch was not run.');
        const expired = formatBatchResultForAgent({ description: 'Check GMV', state: 'DECLINED', decision: { action: 'expired', at: '' }, rows, outputFields: fields, artifacts: [] });
        expect(expired).toContain('Nobody approved running the batch "Check GMV" (2 items) in time, so it was not run.');
    });
});

describe('estimateRemaining', () => {
    test('extrapolates the pilot to the remaining items', () => {
        const estimate = estimateRemaining({
            pilot: [
                { inputTokens: 20_000, cachedInputTokens: 10_000, outputTokens: 1_000, durationMs: 60_000 },
                { inputTokens: 40_000, cachedInputTokens: 30_000, outputTokens: 3_000, durationMs: 120_000 },
            ],
            remainingItems: 100,
            concurrency: 8,
            pricing: { currency: 'usd', input: 1, cachedInput: 0.1, output: 2 },
            quotaWeight: 0.05,
        });
        expect(estimate).toEqual({
            remainingItems: 100,
            tokensPerItem: 32_000,
            tokens: 3_200_000,
            // 1M uncached input × $1 + 2M cached × $0.1 + 0.2M output × $2
            cost: [{ currency: 'USD', amount: 1.6 }],
            // 13 rounds of 8 items, 90 s each
            durationMs: 13 * 90_000,
            quota: 5,
        });
    });

    test('has no cost without a price', () => {
        const estimate = estimateRemaining({ pilot: [], remainingItems: 3, concurrency: 8, quotaWeight: 0.05 });
        expect(estimate).toMatchObject({ tokens: 0, cost: [], durationMs: 0, quota: 0.15 });
    });
});

describe('fanOutInputSchema', () => {
    test('accepts a batch of items with output fields', () => {
        const result = fanOutInputSchema.safeParse({
            description: 'Check GMV',
            task: 'Find how GMV is computed.',
            items: [{ repo: 'github.com/acme/a', metric: 'gmv' }],
            outputFields: fields,
        });
        expect(result.success).toBe(true);
        // Extra fields of an item are kept: they are its details.
        expect(result.success && result.data.items?.[0]).toEqual({ repo: 'github.com/acme/a', metric: 'gmv' });
    });

    test('rejects invalid field names', () => {
        expect(fanOutInputSchema.safeParse({
            description: 'x',
            task: 'y',
            items: [{ repo: 'r' }],
            outputFields: [{ name: '1st field', description: 'z' }],
        }).success).toBe(false);
    });
});

describe('item revisions', () => {
    test('an item ref overrides the batch ref', () => {
        expect(getItemRef({ ref: ' release/2.3 ' }, 'main')).toBe('release/2.3');
        expect(getItemRef({}, 'main')).toBe('main');
        expect(getItemRef({ ref: '' })).toBeUndefined();
        expect(getItemRef({ ref: 42 })).toBeUndefined();
    });

    test('results say which revision the sub-agents worked on', () => {
        const output = formatBatchResultForAgent({
            description: 'Compare branches',
            state: 'COMPLETED',
            rows: [doneRow(0, { key: 'old', input: { repo: 'github.com/acme/report-0', ref: 'v1.0.0' } }), doneRow(1, { key: 'new' })],
            outputFields: fields,
            artifacts: [],
            ref: 'main',
        });
        expect(output).toContain('- old (github.com/acme/report-0@v1.0.0): answered');
        expect(output).toContain('- new (github.com/acme/report-1): answered');
        expect(output).toContain('worked on "main"');
        expect(output).toContain('read_file with `ref`');
    });

    test('the input schema accepts batch and item refs', () => {
        const parsed = fanOutInputSchema.safeParse({
            description: 'Compare', task: 'Check', ref: 'main',
            items: [{ repo: 'github.com/acme/a', ref: 'v1.0.0' }],
            outputFields: fields,
        });
        expect(parsed.success).toBe(true);
    });
});
