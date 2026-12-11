import { describe, expect, it, vi } from "vitest";
import { Budget } from "./budget";
import { SourceLedger } from "./ledger";
import { ContextTracker } from "./contextTracker";
import { ALREADY_IN_CONTEXT_PREFIX, withToolMiddleware } from "./toolMiddleware";
import type { RunContext } from "./context";

vi.mock('server-only', () => ({}));
vi.mock('@sourcebot/shared', () => ({
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    env: {},
}));

const createCtx = (): RunContext => ({
    questionId: 'q',
    userId: 'u',
    orgId: 1,
    scopeRepos: [],
    models: {} as RunContext['models'],
    abortSignal: new AbortController().signal,
    budget: new Budget({ maxSteps: 10, maxTokens: 1_000_000, maxDurationMs: 60_000, answerThreshold: 0.85 }),
    ledger: new SourceLedger(),
    toolCache: new Map(),
    subagentCalls: { count: 0 },
    contextTracker: new ContextTracker(),
});

/** A fake read_file returning the requested lines of a 300-line file. */
const createReadFile = () => vi.fn(async (input: { repo: string, path: string, ref?: string, offset?: number, limit?: number }) => {
    const startLine = input.offset ?? 1;
    const endLine = Math.min(300, startLine + (input.limit ?? 500) - 1);
    return {
        output: `lines ${startLine}-${endLine}`,
        metadata: { path: input.path, repo: input.repo, startLine, endLine, isTruncated: endLine < 300, ref: 'HEAD' },
    };
});

describe('read de-duplication', () => {
    it('points to lines that are still in the context instead of reading them again', async () => {
        const ctx = createCtx();
        const readFile = createReadFile();
        const execute = withToolMiddleware('read_file', readFile, ctx);

        const first = await execute({ repo: 'r', path: 'a.go', offset: 1, limit: 200 }, { toolCallId: 'c1' });
        expect(first.output).toBe('lines 1-200');

        const covered = await execute({ repo: 'r', path: 'a.go', offset: 50, limit: 20 }, { toolCallId: 'c2' });
        expect(covered.output.startsWith(ALREADY_IN_CONTEXT_PREFIX)).toBe(true);
        expect(covered.output).toContain('Lines 50-69');
        expect(readFile).toHaveBeenCalledTimes(1);

        // Not covered: read normally.
        const beyond = await execute({ repo: 'r', path: 'a.go', offset: 150, limit: 100 }, { toolCallId: 'c3' });
        expect(beyond.output).toBe('lines 150-249');

        // Same call repeated while the result is in the context.
        const repeated = await execute({ repo: 'r', path: 'a.go', offset: 1, limit: 200 }, { toolCallId: 'c4' });
        expect(repeated.output.startsWith(ALREADY_IN_CONTEXT_PREFIX)).toBe(true);
        expect(readFile).toHaveBeenCalledTimes(2);
    });

    it('treats a read that reached the end of the file as covering the rest', async () => {
        const ctx = createCtx();
        const execute = withToolMiddleware('read_file', createReadFile(), ctx);
        await execute({ repo: 'r', path: 'a.go', offset: 200 }, { toolCallId: 'c1' });
        const covered = await execute({ repo: 'r', path: 'a.go', offset: 250 }, { toolCallId: 'c2' });
        expect(covered.output).toContain('end of file');
    });

    it('sends the content again once the earlier output was compacted', async () => {
        const ctx = createCtx();
        const readFile = createReadFile();
        const execute = withToolMiddleware('read_file', readFile, ctx);
        await execute({ repo: 'r', path: 'a.go', offset: 1, limit: 200 }, { toolCallId: 'c1' });
        ctx.contextTracker.markCompacted(['c1']);

        const partial = await execute({ repo: 'r', path: 'a.go', offset: 10, limit: 5 }, { toolCallId: 'c2' });
        expect(partial.output).toBe('lines 10-14');
        const repeated = await execute({ repo: 'r', path: 'a.go', offset: 1, limit: 200 }, { toolCallId: 'c3' });
        expect(repeated.output).toContain('lines 1-200');
        expect(repeated.output.startsWith(ALREADY_IN_CONTEXT_PREFIX)).toBe(false);
    });

    it('does not shortcut calls that are not made by the agent (e.g. from the sandbox)', async () => {
        const ctx = createCtx();
        const readFile = createReadFile();
        const execute = withToolMiddleware('read_file', readFile, ctx);
        await execute({ repo: 'r', path: 'a.go' }, { toolCallId: 'c1' });
        const fromSandbox = await execute({ repo: 'r', path: 'a.go', offset: 5, limit: 5 });
        expect(fromSandbox.output).toBe('lines 5-9');
    });

    it('distinguishes files and refs', async () => {
        const ctx = createCtx();
        const readFile = createReadFile();
        const execute = withToolMiddleware('read_file', readFile, ctx);
        await execute({ repo: 'r', path: 'a.go' }, { toolCallId: 'c1' });
        expect((await execute({ repo: 'r', path: 'b.go', offset: 2 }, { toolCallId: 'c2' })).output).toBe('lines 2-300');
        expect((await execute({ repo: 'r', path: 'a.go', ref: 'v1', offset: 2 }, { toolCallId: 'c3' })).output).toBe('lines 2-300');
    });
});
