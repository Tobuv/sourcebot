import { describe, expect, it, vi } from "vitest";
import type { ModelMessage } from "ai";
import { Budget } from "./budget";
import { SourceLedger } from "./ledger";
import { applyDefaultRef, checkRepoScope, getRepeatedCallNote, truncateToolOutput } from "./toolMiddleware";
import { getAnswerText } from "./answer";
import { isTruncatedStep } from "./errors";
import type { DeepSearchMessage } from "../types";
import { ANSWER_NOW_MESSAGE, compactToolResults, COMPACTED_TOOL_OUTPUT_PREFIX, createDeepSearchPrepareStep, estimateTokens, summarizeToolOutput } from "./prepareStep";

vi.mock('@sourcebot/shared', () => ({
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    env: {},
}));

const limits = { maxSteps: 10, maxTokens: 1000, maxDurationMs: 10_000, answerThreshold: 0.8 };

describe('Budget', () => {
    it('requires an answer once any limit crosses the threshold', () => {
        let now = 0;
        const budget = new Budget(limits, () => now);
        expect(budget.mustAnswer).toBe(false);
        for (let i = 0; i < 8; i++) budget.recordStep();
        expect(budget.mustAnswer).toBe(true);
        expect(budget.exhausted).toBe(false);

        const timeBudget = new Budget(limits, () => now);
        now = 8_000;
        expect(timeBudget.mustAnswer).toBe(true);
        now = 10_000;
        expect(timeBudget.exhausted).toBe(true);
    });

    it('tracks tokens', () => {
        const budget = new Budget(limits);
        budget.recordUsage({ inputTokens: 600, outputTokens: 400 });
        expect(budget.tokensExceeded).toBe(true);
        expect(budget.usage.totalTokens).toBe(1000);
    });

    it('creates child budgets from what is left', () => {
        const budget = new Budget(limits);
        for (let i = 0; i < 4; i++) budget.recordStep();
        const child = budget.child(0.5, { maxSteps: 3 });
        expect(child.limits.maxSteps).toBe(3);
        expect(child.limits.maxTokens).toBe(500);
    });

    it('continues from the usage of an earlier run segment', () => {
        let now = 1_000;
        const budget = Budget.restore(limits, {
            steps: 6,
            inputTokens: 300,
            cachedInputTokens: 100,
            outputTokens: 50,
            usageByModel: { main: { inputTokens: 300, cachedInputTokens: 100, outputTokens: 50 } },
            durationMs: 5_000,
        }, () => now);
        expect(budget.usage).toMatchObject({ steps: 6, inputTokens: 300, cachedInputTokens: 100, outputTokens: 50, durationMs: 5_000 });
        // Time spent before the pause counts, the pause itself does not.
        now = 3_000;
        expect(budget.usage.durationMs).toBe(7_000);
        expect(budget.remainingDurationMs).toBe(3_000);

        budget.recordStep();
        budget.recordUsage({ inputTokens: 100, outputTokens: 10 }, 'main');
        expect(budget.usage.steps).toBe(7);
        expect(budget.usageByModel.main).toEqual({ inputTokens: 400, cachedInputTokens: 100, outputTokens: 60 });
        // 7 of 10 steps, 7s of 10s: past the 0.8 threshold only once time passes.
        expect(budget.mustAnswer).toBe(false);
        now = 4_000;
        expect(budget.mustAnswer).toBe(true);
    });
});

describe('SourceLedger', () => {
    it('deduplicates files and matches references loosely', () => {
        const ledger = new SourceLedger();
        const file = { type: 'file' as const, repo: 'github.com/acme/web', path: 'src/auth.ts', revision: 'HEAD', name: 'auth.ts' };
        ledger.addSource(file);
        ledger.addSource(file);
        ledger.addSearch({ tool: 'grep', query: 'login', repo: 'github.com/acme/api', resultCount: 3 });
        expect(ledger.fileEntries).toHaveLength(1);
        expect(ledger.entries).toHaveLength(2);
        expect(ledger.hasFile('github.com/acme/web', 'src/auth.ts')).toBe(true);
        expect(ledger.hasFile('github.com/acme/web', 'src/other.ts')).toBe(false);
        expect(ledger.repos.sort()).toEqual(['github.com/acme/api', 'github.com/acme/web']);
    });

    it('merges child ledgers', () => {
        const parent = new SourceLedger();
        const child = new SourceLedger();
        child.addSearch({ tool: 'grep', query: 'x' });
        parent.merge(child);
        expect(parent.entries).toHaveLength(1);
    });
});

describe('tool middleware helpers', () => {
    it('rejects repositories outside of the scope', () => {
        expect(checkRepoScope({ repo: 'a' }, [])).toBeUndefined();
        expect(checkRepoScope({ repo: 'a' }, ['a', 'b'])).toBeUndefined();
        expect(checkRepoScope({ repo: 'c' }, ['a', 'b'])).toContain('"c"');
        expect(checkRepoScope({}, ['a'])).toBeUndefined();
    });

    it('does not list a large scope in the error', () => {
        const scope = Array.from({ length: 200 }, (_, index) => `github.com/acme/repo-${index}`);
        const error = checkRepoScope({ repo: 'github.com/acme/other' }, scope);
        expect(error).toContain('200 repositories in scope');
        expect(error).toContain('list_repos');
        expect(error).not.toContain('repo-150');
    });

    it('tells the model to stop repeating a call whose result keeps being compacted', () => {
        expect(getRepeatedCallNote(1)).toContain('Same call already made');
        expect(getRepeatedCallNote(2)).toContain('3 times');
        expect(getRepeatedCallNote(2)).toContain('write down');
    });

    it('truncates long outputs with a hint', () => {
        expect(truncateToolOutput('abc', 10)).toBe('abc');
        const truncated = truncateToolOutput('x'.repeat(20), 10);
        expect(truncated.startsWith('x'.repeat(10))).toBe(true);
        expect(truncated).toContain('10 more characters');
    });
});

const toolMessage = (id: string, size: number): ModelMessage => ({
    role: 'tool',
    content: [{ type: 'tool-result', toolCallId: id, toolName: 'grep', output: { type: 'text', value: 'y'.repeat(size) } }],
});

describe('prepareStep', () => {
    it('compacts old, large tool results only', () => {
        const messages: ModelMessage[] = [
            { role: 'user', content: 'q' },
            toolMessage('1', 5000),
            toolMessage('2', 10),
            toolMessage('3', 5000),
        ];
        const compacted = compactToolResults(messages, { keepRecent: 1 });
        expect(JSON.stringify(compacted[1])).toContain(COMPACTED_TOOL_OUTPUT_PREFIX);
        expect(compacted[2]).toEqual(messages[2]);
        expect(compacted[3]).toEqual(messages[3]);
    });

    it('compacts the oldest results first, only until the target is met', () => {
        const messages: ModelMessage[] = [
            { role: 'user', content: 'q' },
            toolMessage('1', 8000),
            toolMessage('2', 8000),
            toolMessage('3', 8000),
            toolMessage('4', 8000),
        ];
        const compactedIds: string[] = [];
        // About 8000 tokens in total: removing the two oldest results gets it below 5000.
        const compacted = compactToolResults(messages, { keepRecent: 1, targetTokens: 5000 }, (id) => compactedIds.push(id));
        expect(compactedIds).toEqual(['1', '2']);
        expect(compacted[3]).toEqual(messages[3]);
        expect(compacted[4]).toEqual(messages[4]);
        expect(estimateTokens(compacted)).toBeLessThanOrEqual(5000);
        // Nothing to do once the context is below the target.
        expect(compactToolResults(compacted, { keepRecent: 1, targetTokens: 5000 })).toEqual(compacted);
    });

    it('summarizes compacted file reads with the file and line range', () => {
        const content = Array.from({ length: 80 }, (_, i) => `${i + 21}: line ${i + 21} ${'z'.repeat(20)}`).join('\n');
        const output = `<repo>github.com/acme/app</repo>\n<path>src/main.go</path>\n<url>https://x</url>\n<content>\n${content}\n</content>`;
        const summary = summarizeToolOutput('read_file', output);
        expect(summary.startsWith(COMPACTED_TOOL_OUTPUT_PREFIX)).toBe(true);
        expect(summary).toContain('github.com/acme/app: src/main.go lines 21-100');
        expect(summary).not.toContain('line 50');
    });

    it('keeps the beginning of other compacted outputs', () => {
        const output = ['Found 40 files matching "**/*.go":', '', '[github.com/acme/app]', ...Array.from({ length: 40 }, (_, i) => `  pkg/file${i}.go`)].join('\n');
        const summary = summarizeToolOutput('glob', output);
        expect(summary).toContain('Found 40 files');
        expect(summary).toContain('pkg/file0.go');
        expect(summary).not.toContain('pkg/file39.go');
        expect(summary).toContain('(28 more lines)');
    });

    it('never compacts code_finder and load_skill results', () => {
        const message = (toolName: string): ModelMessage => ({
            role: 'tool',
            content: [{ type: 'tool-result', toolCallId: toolName, toolName, output: { type: 'content', value: [{ type: 'text', text: 'k'.repeat(5000) }] } }],
        });
        const messages: ModelMessage[] = [message('code_finder'), message('load_skill'), message('list_tree'), { role: 'user', content: 'q' }];
        const compacted = compactToolResults(messages, { keepRecent: 1 });
        expect(compacted[0]).toEqual(messages[0]);
        expect(compacted[1]).toEqual(messages[1]);
        expect(JSON.stringify(compacted[2])).toContain(COMPACTED_TOOL_OUTPUT_PREFIX);
        // Already compacted outputs are left alone.
        expect(compactToolResults(compacted, { keepRecent: 1 })).toEqual(compacted);
    });

    it('forces the answer phase when the budget is nearly exhausted', () => {
        const budget = new Budget(limits);
        const prepareStep = createDeepSearchPrepareStep({ budget, compactionThresholdTokens: 1_000_000 });
        const messages: ModelMessage[] = [{ role: 'user', content: 'q' }];
        expect(prepareStep({ messages })).toEqual({ messages });

        for (let i = 0; i < 9; i++) budget.recordStep();
        const result = prepareStep({ messages });
        expect(result.toolChoice).toBe('none');
        expect(result.messages[result.messages.length - 1]).toEqual({ role: 'user', content: ANSWER_NOW_MESSAGE });
    });

    it('keeps compacted messages stable across steps', () => {
        const budget = new Budget(limits);
        const prepareStep = createDeepSearchPrepareStep({ budget, compactionThresholdTokens: 1000, keepRecentMessages: 1 });
        const messages: ModelMessage[] = [{ role: 'user', content: 'q' }, toolMessage('1', 5000), toolMessage('2', 5000)];
        const first = prepareStep({ messages }).messages;
        expect(JSON.stringify(first[1])).toContain(COMPACTED_TOOL_OUTPUT_PREFIX);
        const second = prepareStep({ messages: [...messages, { role: 'user', content: 'next' }] }).messages;
        expect(second[1]).toEqual(first[1]);
        expect(second).toHaveLength(4);
    });
});

describe('getAnswerText', () => {
    const message = (parts: unknown[]) => ({ id: 'm', role: 'assistant', parts }) as unknown as DeepSearchMessage;

    it('returns the tagged answer', () => {
        expect(getAnswerText(message([
            { type: 'text', text: 'Looking around.' },
            { type: 'tool-grep', toolCallId: '1', state: 'output-available', input: {}, output: '' },
            { type: 'text', text: '<!--answer-->\nThe answer.' },
        ]))).toBe('The answer.');
    });

    it('ignores narration followed by a tool call', () => {
        expect(getAnswerText(message([
            { type: 'text', text: "I'll explore the repository first." },
            { type: 'tool-list_tree', toolCallId: '1', state: 'input-streaming', input: {} },
        ]))).toBeUndefined();
    });

    it('falls back to the final untagged text after the last tool call', () => {
        expect(getAnswerText(message([
            { type: 'tool-grep', toolCallId: '1', state: 'output-available', input: {}, output: '' },
            { type: 'text', text: 'Final answer without tag.' },
        ]))).toBe('Final answer without tag.');
    });

    it('returns undefined for an empty message', () => {
        expect(getAnswerText(message([]))).toBeUndefined();
    });
});

describe('isTruncatedStep', () => {
    it('flags a step whose tool call was cut off', () => {
        expect(isTruncatedStep({ finishReason: 'other', content: [{ type: 'text' }, { type: 'tool-call', invalid: true }] })).toBe(true);
    });

    it('flags an empty step without a finish reason', () => {
        expect(isTruncatedStep({ finishReason: 'other', content: [] })).toBe(true);
    });

    it('accepts complete steps', () => {
        expect(isTruncatedStep({ finishReason: 'tool-calls', content: [{ type: 'tool-call', invalid: true }] })).toBe(false);
        expect(isTruncatedStep({ finishReason: 'other', content: [{ type: 'text' }] })).toBe(false);
        expect(isTruncatedStep({ finishReason: 'stop', content: [] })).toBe(false);
    });
});

describe('applyDefaultRef', () => {
    it('sets the default revision on calls that do not name one', () => {
        expect(applyDefaultRef({ pattern: 'x' }, 'dev', true)).toEqual({ pattern: 'x', ref: 'dev' });
        // `HEAD` is the schema default of read_file and list_tree.
        expect(applyDefaultRef({ path: 'a', ref: 'HEAD' }, 'dev', true)).toEqual({ path: 'a', ref: 'dev' });
        expect(applyDefaultRef({ path: 'a', ref: 'v1.0.0' }, 'dev', true)).toEqual({ path: 'a', ref: 'v1.0.0' });
    });

    it('leaves other tools and runs without a default revision alone', () => {
        expect(applyDefaultRef({ repo: 'r' }, 'dev', false)).toEqual({ repo: 'r' });
        expect(applyDefaultRef({ pattern: 'x' }, undefined, true)).toEqual({ pattern: 'x' });
    });
});
