import { describe, expect, it, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import type { LanguageModelV3CallOptions, LanguageModelV3Content } from "@ai-sdk/provider";
import { Budget } from "./budget";
import { SourceLedger } from "./ledger";
import type { RunContext } from "./context";
import { CODE_FINDER_MAX_CALLS, extractReport, formatCodeFinderOutput, runCodeFinder } from "./codeFinder";
import { ContextTracker } from "./contextTracker";

vi.mock('server-only', () => ({ default: vi.fn() }));
vi.mock('@sourcebot/shared', () => ({
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    env: {},
}));

// The sub-agent's code tools are replaced by a fake `read_file` that records what it read in the run's ledger.
vi.mock('./tools', async () => {
    const { tool } = await import('ai');
    const { z } = await import('zod');
    return {
        createReadOnlyCodeTools: (ctx: RunContext) => ({
            read_file: tool({
                description: 'Read a file',
                inputSchema: z.object({ repo: z.string(), path: z.string() }),
                execute: async ({ repo, path }) => {
                    ctx.ledger.addSource({ type: 'file', repo, path, revision: 'HEAD', name: path.split('/').pop() ?? path });
                    return `contents of ${path}`;
                },
            }),
        }),
    };
});

const usage = (input: number, output: number) => ({
    inputTokens: { total: input, noCache: input, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: output, text: output, reasoning: undefined },
});

const toolCall = (toolName: string, input: unknown): LanguageModelV3Content => ({
    type: 'tool-call',
    toolCallId: `${toolName}-${Math.random()}`,
    toolName,
    input: JSON.stringify(input),
});

/** A model that plays back one response per step. */
const scriptedModel = (responses: LanguageModelV3Content[][]) => {
    const calls: LanguageModelV3CallOptions[] = [];
    const model = new MockLanguageModelV3({
        doGenerate: async (options) => {
            calls.push(options);
            const content = responses[Math.min(calls.length - 1, responses.length - 1)];
            const isToolCall = content.some((part) => part.type === 'tool-call');
            return {
                content,
                finishReason: { unified: isToolCall ? 'tool-calls' : 'stop', raw: undefined },
                usage: usage(100, 10),
                warnings: [],
            };
        },
    });
    return { model, calls };
};

const createContext = (model: MockLanguageModelV3): RunContext => {
    const runModel = { model, key: 'mock', displayName: 'Mock' };
    return {
        questionId: 'q1',
        userId: 'u1',
        orgId: 1,
        scopeRepos: [],
        models: { main: runModel, fast: runModel },
        abortSignal: new AbortController().signal,
        budget: new Budget({ maxSteps: 100, maxTokens: 1_000_000, maxDurationMs: 600_000, answerThreshold: 0.85 }),
        ledger: new SourceLedger(),
        toolCache: new Map(),
        subagentCalls: { count: 0 },
        contextTracker: new ContextTracker(),
    };
};

const REPO = 'github.com/acme/app';

describe('runCodeFinder', () => {
    it('returns the reported locations and merges sources and usage into the parent run', async () => {
        const { model, calls } = scriptedModel([
            [toolCall('read_file', { repo: REPO, path: 'src/auth.ts' })],
            [toolCall('report_findings', {
                summary: 'Requests are authenticated in `authenticate`.',
                locations: [
                    { path: '/src/auth.ts', startLine: 10, endLine: 20, reason: 'Defines authenticate' },
                    { path: 'src/other.ts', reason: 'Mentioned in a comment' },
                ],
            })],
        ]);
        const ctx = createContext(model);

        const result = await runCodeFinder({ query: 'where are requests authenticated', repo: REPO }, ctx);

        expect(calls).toHaveLength(2);
        expect(result.metadata).toMatchObject({
            repo: REPO,
            summary: 'Requests are authenticated in `authenticate`.',
            incomplete: false,
            steps: 2,
            filesRead: 1,
            inputTokens: 200,
            outputTokens: 20,
        });
        expect(result.metadata.locations).toEqual([
            { path: 'src/auth.ts', startLine: 10, endLine: 20, reason: 'Defines authenticate', verified: true },
            { path: 'src/other.ts', reason: 'Mentioned in a comment', verified: false },
        ]);
        expect(result.output).toContain(`${REPO}::src/auth.ts:10-20 — Defines authenticate`);
        expect(result.output).toContain('not verified');

        // The parent run sees what the sub-agent read and pays for its tokens (but not its steps).
        expect(ctx.ledger.hasFile(REPO, 'src/auth.ts')).toBe(true);
        expect(ctx.budget.usage).toMatchObject({ inputTokens: 200, outputTokens: 20, steps: 0 });
        expect(ctx.subagentCalls.count).toBe(1);
    });

    it('only offers the sub-agent read-only tools and the report tool, and restricts it to the repository', async () => {
        const { model, calls } = scriptedModel([[toolCall('report_findings', { summary: 'Nothing', locations: [] })]]);
        await runCodeFinder({ query: 'x', repo: REPO, revision: 'v2' }, createContext(model));

        expect(calls[0].tools?.map((tool) => tool.name).sort()).toEqual(['read_file', 'report_findings']);
        const system = calls[0].prompt.find((message) => message.role === 'system');
        expect(JSON.stringify(system)).toContain(REPO);
        expect(JSON.stringify(system)).toContain('v2');
    });

    it('marks the result incomplete when the sub-agent answers without reporting', async () => {
        const { model } = scriptedModel([[{ type: 'text', text: 'It is in src/auth.ts' }]]);
        const result = await runCodeFinder({ query: 'x', repo: REPO }, createContext(model));
        expect(result.metadata).toMatchObject({ summary: 'It is in src/auth.ts', locations: [], incomplete: true });
    });

    it('forces a report on the last step', async () => {
        // A model that never stops reading files.
        const { model, calls } = scriptedModel([[toolCall('read_file', { repo: REPO, path: 'a.ts' })]]);
        await runCodeFinder({ query: 'x', repo: REPO }, createContext(model));
        const last = calls[calls.length - 1];
        expect(last.toolChoice).toEqual({ type: 'tool', toolName: 'report_findings' });
    });

    it('limits the number of calls per question', async () => {
        const { model } = scriptedModel([[toolCall('report_findings', { summary: 'ok', locations: [] })]]);
        const ctx = createContext(model);
        ctx.subagentCalls.count = CODE_FINDER_MAX_CALLS;
        await expect(runCodeFinder({ query: 'x', repo: REPO }, ctx)).rejects.toThrow(/at most/);
    });
});

describe('extractReport', () => {
    it('uses the last valid report and falls back to the text', () => {
        const report = { summary: 's', locations: [{ path: 'a.ts', reason: 'r' }] };
        expect(extractReport([{ toolCalls: [{ toolName: 'report_findings', input: report }] }], 'text')).toEqual({ report, reported: true });
        expect(extractReport([{ toolCalls: [{ toolName: 'report_findings', input: { bad: true } }] }], 'text')).toEqual({
            report: { summary: 'text', locations: [] },
            reported: false,
        });
    });
});

describe('formatCodeFinderOutput', () => {
    it('gives the revision of the locations', () => {
        const output = formatCodeFinderOutput({
            repo: REPO, revision: 'release/2.3', summary: 'Found it.', incomplete: false,
            locations: [{ path: 'src/a.ts', startLine: 3, endLine: 9, reason: 'the retry loop', verified: true }],
        });
        expect(output).toContain(`- ${REPO}@release/2.3::src/a.ts:3-9 — the retry loop`);
        expect(output).toContain('with `ref` set to "release/2.3"');
    });

    it('says when nothing was found and when the result is incomplete', () => {
        const output = formatCodeFinderOutput({ repo: REPO, summary: '', locations: [], incomplete: true });
        expect(output).toContain('No locations were found.');
        expect(output).toContain('incomplete');
    });
});
