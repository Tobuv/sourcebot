import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    findBatch: vi.fn(),
    hasActiveBatch: vi.fn(),
    countBatches: vi.fn(),
    createFanoutBatch: vi.fn(),
    getReviewStats: vi.fn(),
    repoFindMany: vi.fn(),
    itemFindMany: vi.fn(),
    artifactFindMany: vi.fn(),
    findConversationArtifact: vi.fn(),
    readArtifactContent: vi.fn(),
}));

vi.mock('server-only', () => ({ default: vi.fn() }));
vi.mock('@sourcebot/db', () => ({
    Prisma: {
        PrismaClientKnownRequestError: class extends Error {
            constructor(message: string, readonly code: string) {
                super(message);
            }
        },
    },
}));
vi.mock('@sourcebot/shared', () => ({
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    env: { DEEPSEARCH_FANOUT_APPROVAL_THRESHOLD: 10, DEEPSEARCH_FANOUT_MAX_ITEMS: 500 },
}));
vi.mock('@/middleware/withAuth', () => ({
    getAuthContext: async () => ({ prisma: { repo: { findMany: mocks.repoFindMany } } }),
}));
vi.mock('@/prisma', () => ({
    __unsafePrisma: {
        deepSearchFanoutItem: { findMany: mocks.itemFindMany },
        deepSearchArtifact: { findMany: mocks.artifactFindMany },
    },
}));
vi.mock('../artifacts/artifacts.server', () => ({
    findConversationArtifact: mocks.findConversationArtifact,
    readArtifactContent: mocks.readArtifactContent,
}));
vi.mock('../fanout/batch.server', () => ({
    findBatch: mocks.findBatch,
    hasActiveBatch: mocks.hasActiveBatch,
    countBatches: mocks.countBatches,
    createFanoutBatch: mocks.createFanoutBatch,
    getReviewStats: mocks.getReviewStats,
}));

import { Prisma } from '@sourcebot/db';
import { createFanOutTool } from './fanOut';
import { SourceLedger } from './ledger';
import type { RunContext } from './context';

const REPOS = ['github.com/acme/a', 'github.com/acme/b'];

const createContext = (overrides: Partial<RunContext> = {}) => ({
    questionId: 'q1',
    conversationId: 'c1',
    userId: 'u1',
    orgId: 1,
    scopeRepos: [],
    models: { fast: { key: 'fast-model' }, main: { key: 'main-model' } },
    ledger: new SourceLedger(),
    ...overrides,
}) as unknown as RunContext;

const input = (overrides: Record<string, unknown> = {}) => ({
    description: 'Check GMV',
    task: 'Find how GMV is computed.',
    items: REPOS.map((repo) => ({ repo })),
    outputFields: [{ name: 'formula', description: 'The formula.' }],
    ...overrides,
});

const settle = (ctx: RunContext, callInput: unknown, toolCallId = 'call-1') =>
    createFanOutTool(ctx).pausing.settle({ toolCallId, toolName: 'fan_out', input: callInput });

beforeEach(() => {
    vi.clearAllMocks();
    mocks.findBatch.mockResolvedValue(null);
    mocks.hasActiveBatch.mockResolvedValue(false);
    mocks.countBatches.mockResolvedValue(0);
    mocks.createFanoutBatch.mockResolvedValue(undefined);
    mocks.getReviewStats.mockResolvedValue({ unreviewedItems: 0, finishedItems: 0 });
    mocks.repoFindMany.mockImplementation(async ({ where }: { where: { name: { in: string[] } } }) =>
        where.name.in.filter((name) => REPOS.includes(name)).map((name) => ({ name })));
});

describe('fan_out: starting a batch', () => {
    test('creates the batch, records its repositories as sources and waits', async () => {
        const ctx = createContext();
        expect(await settle(ctx, input())).toEqual({ type: 'wait', state: 'WAITING' });

        expect(mocks.createFanoutBatch).toHaveBeenCalledWith({
            questionId: 'q1',
            toolCallId: 'call-1',
            description: 'Check GMV',
            spec: {
                number: 1,
                task: 'Find how GMV is computed.',
                outputFields: [{ name: 'formula', description: 'The formula.' }],
                tools: 'repository',
                maxStepsPerItem: 15,
                pilotIndices: [],
                modelKey: 'fast-model',
            },
            items: [
                { key: '1', repo: REPOS[0], input: { repo: REPOS[0] } },
                { key: '2', repo: REPOS[1], input: { repo: REPOS[1] } },
            ],
        });
        expect(ctx.ledger.entries).toEqual([{
            type: 'search',
            tool: 'fan_out',
            query: 'Check GMV (batch 1)',
            resultCount: 2,
            resultRepos: REPOS,
        }]);
    });

    test('large batches run a pilot first', async () => {
        const items = Array.from({ length: 12 }, (_, index) => ({ key: `item-${index}`, repo: REPOS[index % 2] }));
        await settle(createContext(), input({ items }));
        expect(mocks.createFanoutBatch.mock.calls[0][0].spec.pilotIndices).toEqual([0, 3, 6, 8, 11]);
    });

    test('splitting a list into small batches does not skip the review', async () => {
        // 6 items already ran without review: 6 more take the question past the threshold (10).
        mocks.getReviewStats.mockResolvedValue({ unreviewedItems: 6, finishedItems: 6 });
        const items = Array.from({ length: 6 }, (_, index) => ({ key: `item-${index}`, repo: REPOS[index % 2] }));
        expect(await settle(createContext(), input({ items }))).toEqual({ type: 'wait', state: 'WAITING' });
        expect(mocks.createFanoutBatch.mock.calls[0][0].spec.pilotIndices).toEqual([0, 1, 3, 4, 5]);
    });

    test('small batches over the threshold wait for approval before they run', async () => {
        mocks.getReviewStats.mockResolvedValue({ unreviewedItems: 9, finishedItems: 9 });
        expect(await settle(createContext(), input())).toEqual({ type: 'wait', state: 'AWAITING_APPROVAL' });
        expect(mocks.createFanoutBatch.mock.calls[0][0].spec).toMatchObject({ pilotIndices: [], approveFirst: true, previousItems: 9 });
    });

    test('reads the items from an exported file', async () => {
        mocks.findConversationArtifact.mockResolvedValue({ name: 'repos.csv' });
        mocks.readArtifactContent.mockResolvedValue(`repo,metric\n${REPOS[0]},gmv\n`);
        await settle(createContext(), input({ items: undefined, itemsFile: 'repos.csv' }));
        expect(mocks.findConversationArtifact).toHaveBeenCalledWith('c1', 'repos.csv');
        expect(mocks.createFanoutBatch.mock.calls[0][0].items).toEqual([
            { key: '1', repo: REPOS[0], input: { repo: REPOS[0], metric: 'gmv' } },
        ]);
    });

    test('a call settled twice at the same time starts one batch', async () => {
        mocks.createFanoutBatch.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('Unique constraint failed', 'P2002' as never));
        const ctx = createContext();
        expect(await settle(ctx, input())).toEqual({ type: 'wait', state: 'WAITING' });
        // Recorded once, even when settled again.
        await settle(ctx, input());
        expect(ctx.ledger.entries).toHaveLength(1);
    });

    test('other errors creating the batch are not swallowed', async () => {
        mocks.createFanoutBatch.mockRejectedValue(new Error('database down'));
        await expect(settle(createContext(), input())).rejects.toThrow('database down');
    });
});

describe('fan_out: invalid calls', () => {
    const errorOf = async (ctx: RunContext, callInput: unknown) => {
        const outcome = await settle(ctx, callInput);
        expect(outcome.type).toBe('error');
        expect(mocks.createFanoutBatch).not.toHaveBeenCalled();
        return outcome.type === 'error' ? outcome.errorText : '';
    };

    test('rejects invalid input', async () => {
        expect(await errorOf(createContext(), input({ outputFields: [] }))).toContain('Invalid input: outputFields');
        expect(await errorOf(createContext(), input({ itemsFile: 'repos.csv' }))).toBe('Give either `items` or `itemsFile`.');
        expect(await errorOf(createContext(), input({ items: undefined }))).toBe('Give either `items` or `itemsFile`.');
    });

    test('runs one batch at a time', async () => {
        mocks.hasActiveBatch.mockResolvedValue(true);
        expect(await errorOf(createContext(), input())).toContain('Run one batch at a time');
    });

    test('only uses repositories in scope that the user can see', async () => {
        expect(await errorOf(createContext({ scopeRepos: [REPOS[0]] }), input())).toContain(`outside the conversation's scope: ${REPOS[1]}`);
        expect(await errorOf(createContext(), input({ items: [{ repo: 'github.com/other/secret' }] })))
            .toContain('Unknown repositories (or not accessible): github.com/other/secret');
    });

    test('reports a missing items file', async () => {
        mocks.findConversationArtifact.mockResolvedValue(null);
        expect(await errorOf(createContext(), input({ items: undefined, itemsFile: 'nope.csv' }))).toContain('No file "nope.csv"');
    });
});

describe('fan_out: a batch that exists', () => {
    const batch = (state: string) => ({
        id: 'b1',
        questionId: 'q1',
        toolCallId: 'call-1',
        description: 'Check GMV',
        state,
        totalItems: 2,
        inputTokens: 1_000,
        cachedInputTokens: 500,
        outputTokens: 100,
        artifactIds: ['a1'],
        decision: null,
        startedAt: new Date('2026-12-16T00:00:00Z'),
        finishedAt: new Date('2026-12-16T00:10:00Z'),
        spec: { number: 1, task: 't', outputFields: [{ name: 'formula', description: 'f' }], tools: 'repository', maxStepsPerItem: 15, pilotIndices: [], modelKey: 'fast-model' },
    });

    test('waits while it runs or awaits approval', async () => {
        for (const [state, wait] of [['PILOT', 'WAITING'], ['RUNNING', 'WAITING'], ['AWAITING_APPROVAL', 'AWAITING_APPROVAL']]) {
            mocks.findBatch.mockResolvedValue(batch(state));
            expect(await settle(createContext(), input())).toEqual({ type: 'wait', state: wait });
        }
        expect(mocks.createFanoutBatch).not.toHaveBeenCalled();
    });

    test('returns the results of a finished batch', async () => {
        mocks.findBatch.mockResolvedValue(batch('COMPLETED'));
        mocks.itemFindMany.mockResolvedValue([
            { index: 0, key: '1', repo: REPOS[0], input: { repo: REPOS[0] }, state: 'DONE', result: { outcome: 'answered', fields: { formula: 'sum(x)' }, evidence: [{ path: 'gmv.sql', verified: true }] }, error: null },
            { index: 1, key: '2', repo: REPOS[1], input: { repo: REPOS[1] }, state: 'FAILED', result: null, error: 'Model error' },
        ]);
        mocks.artifactFindMany.mockResolvedValue([{ id: 'a1', name: 'fanout-1.csv', mimeType: 'text/csv', size: 10 }]);

        const ctx = createContext();
        const outcome = await settle(ctx, input());
        expect(outcome.type).toBe('output');
        if (outcome.type !== 'output') {
            return;
        }
        const result = outcome.output as { output: string, metadata: Record<string, unknown> };
        expect(result.output).toContain('finished: 2 items, 1 done, 1 failed');
        expect(result.metadata).toMatchObject({
            batchId: 'b1',
            state: 'COMPLETED',
            doneItems: 1,
            failedItems: 1,
            outcomes: { answered: 1, not_found: 0, unclear: 0 },
            artifacts: [{ id: 'a1', name: 'fanout-1.csv', mimeType: 'text/csv', size: 10 }],
            durationMs: 600_000,
        });
        // Restored runs that lost the record get it again.
        expect(ctx.ledger.entries).toEqual([expect.objectContaining({ query: 'Check GMV (batch 1)', resultRepos: REPOS })]);
    });
});
