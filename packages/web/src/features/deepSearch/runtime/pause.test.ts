import { describe, expect, test, vi } from 'vitest';
import { settlePendingCalls, type PausingTool } from './pause';

vi.mock('server-only', () => ({ default: vi.fn() }));
vi.mock('@/prisma', () => ({ __unsafePrisma: {} }));
vi.mock('@sourcebot/shared', () => ({
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    env: {},
}));
vi.mock('../worker/queue', () => ({ enqueueQuestion: vi.fn() }));
vi.mock('./events', () => ({ getRunProgress: vi.fn(), publishQuestionState: vi.fn() }));

const call = (toolCallId: string, toolName = 'fan_out') => ({ toolCallId, toolName, input: {} });

describe('settlePendingCalls', () => {
    test('collects ready results and the state to wait in', async () => {
        const outcomes: Record<string, Awaited<ReturnType<PausingTool['settle']>>> = {
            ready: { type: 'output', output: 'done' },
            running: { type: 'wait', state: 'WAITING' },
        };
        const tools = { fan_out: { settle: async ({ toolCallId }: { toolCallId: string }) => outcomes[toolCallId] } };

        const settled = await settlePendingCalls([call('ready'), call('running'), call('grep-call', 'grep')], tools);
        expect([...settled.results.entries()]).toEqual([['ready', { type: 'output', output: 'done' }]]);
        expect(settled.wait).toBe('WAITING');
    });

    test('waiting for approval takes precedence over waiting for background work', async () => {
        const states = ['WAITING', 'AWAITING_APPROVAL', 'WAITING'] as const;
        let index = 0;
        const tools = { fan_out: { settle: async () => ({ type: 'wait' as const, state: states[index++] }) } };
        const settled = await settlePendingCalls([call('a'), call('b'), call('c')], tools);
        expect(settled.wait).toBe('AWAITING_APPROVAL');
        expect(settled.results.size).toBe(0);
    });

    test('answers a call with the error its tool threw', async () => {
        const tools = { fan_out: { settle: async () => { throw new Error('Too many items'); } } };
        const settled = await settlePendingCalls([call('a')], tools);
        expect(settled.results.get('a')).toEqual({ type: 'error', errorText: 'Too many items' });
        expect(settled.wait).toBeUndefined();
    });
});
