import { describe, expect, it, vi } from "vitest";
import { StatusCodes } from "http-status-codes";
import { ErrorCode } from "@/lib/errorCodes";
import type { ConversationResponse } from "../schemas";
import { parseConversationRef } from "../conversationReader/types";
import { Budget } from "./budget";
import type { RunContext } from "./context";
import { SourceLedger } from "./ledger";
import { createReadConversationTool, formatConversation, runReadConversation } from "./readConversation";
import { MAX_TOOL_OUTPUT_CHARS } from "../constants";
import { ContextTracker } from "./contextTracker";

vi.mock('server-only', () => ({ default: vi.fn() }));
vi.mock('@sourcebot/shared', () => ({
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    env: {},
}));

const ID = 'cmxh5x2sn0007dde5qcq41ofd';
const TOKEN = 'h1XUKg3XvJ2a6wWQyV0dQpYv1jGx9b2R';

const createContext = (): RunContext => ({
    questionId: 'q1',
    conversationId: 'cmxcurrent00000000000000a',
    userId: 'u1',
    orgId: 1,
    scopeRepos: [],
    models: {} as RunContext['models'],
    abortSignal: new AbortController().signal,
    budget: new Budget({ maxSteps: 100, maxTokens: 1_000_000, maxDurationMs: 600_000, answerThreshold: 0.85 }),
    ledger: new SourceLedger(),
    toolCache: new Map(),
    subagentCalls: { count: 0 },
    contextTracker: new ContextTracker(),
});

const conversation: ConversationResponse = {
    id: ID,
    title: 'Startup entries',
    url: `https://example.com/deepsearch/${ID}`,
    isOwner: false,
    searchScopes: [],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    questions: [
        {
            id: 'q-a',
            index: 0,
            question: 'Where is main?',
            mentions: [],
            mode: 'standard',
            state: 'COMPLETED',
            answer: 'In `cmd/main.go`.',
            sources: [
                { type: 'file', repo: 'github.com/acme/app', path: 'cmd/main.go', revision: 'HEAD', name: 'main.go' },
                { type: 'search', tool: 'grep', query: 'func main', resultRepos: ['github.com/acme/lib'] },
            ],
            artifacts: [],
            stepCount: 3,
            usage: { inputTokens: 10, outputTokens: 5 },
            source: 'web',
            createdAt: '2026-12-10T00:00:00.000Z',
        },
        {
            id: 'q-b',
            index: 1,
            question: 'And the tests?',
            mentions: [],
            mode: 'standard',
            state: 'ERROR',
            error: { code: 'ERROR_INTERNAL', message: 'Model unavailable' },
            sources: [],
            artifacts: [],
            stepCount: 0,
            usage: { inputTokens: 0, outputTokens: 0 },
            source: 'web',
            createdAt: '2026-12-10T00:00:00.000Z',
        },
    ],
};

describe('parseConversationRef', () => {
    it('accepts conversation URLs, share links and bare ids', () => {
        expect(parseConversationRef(`https://code.example.com/deepsearch/${ID}?x=1`)).toEqual({ conversationId: ID });
        expect(parseConversationRef(`/deepsearch/shared/${TOKEN}`)).toEqual({ shareToken: TOKEN });
        expect(parseConversationRef(` ${ID} `)).toEqual({ conversationId: ID });
    });

    it('rejects anything else', () => {
        expect(parseConversationRef('https://example.com/search?q=x')).toBeUndefined();
        expect(parseConversationRef('/deepsearch/shared/..%2F')).toBeUndefined();
        expect(parseConversationRef('main.go')).toBeUndefined();
    });
});

describe('runReadConversation', () => {
    it('loads the conversation through the share link and reports the repositories it draws on', async () => {
        const load = vi.fn().mockResolvedValue(conversation);

        const result = await runReadConversation({ conversation: `https://example.com/deepsearch/shared/${TOKEN}` }, createContext(), load);

        expect(load).toHaveBeenCalledWith({ shareToken: TOKEN });
        expect(result.metadata).toEqual({
            conversationId: ID,
            title: 'Startup entries',
            url: conversation.url,
            path: `/deepsearch/shared/${TOKEN}`,
            questionCount: 2,
            repos: ['github.com/acme/app', 'github.com/acme/lib'],
        });
        expect(result.output).toContain('In `cmd/main.go`.');
        expect(result.output).toContain('- github.com/acme/app::cmd/main.go');
        expect(result.output).toContain('the research failed — Model unavailable');
    });

    it('does not reload the current conversation', async () => {
        const load = vi.fn();
        const result = await runReadConversation({ conversation: 'cmxcurrent00000000000000a' }, createContext(), load);
        expect(load).not.toHaveBeenCalled();
        expect(result.output).toContain('current conversation');
    });

    it('fails without revealing whether an inaccessible conversation exists', async () => {
        const load = vi.fn().mockResolvedValue({ statusCode: StatusCodes.FORBIDDEN, errorCode: ErrorCode.DEEPSEARCH_REPO_ACCESS_DENIED, message: 'denied' });
        await expect(runReadConversation({ conversation: ID }, createContext(), load)).rejects.toThrow('not found or the user does not have access');
    });
});

describe('createReadConversationTool', () => {
    it('records the conversation repositories in the run ledger so that viewers need access to them', async () => {
        const ctx = createContext();
        const readTool = createReadConversationTool(ctx, vi.fn().mockResolvedValue(conversation));

        await readTool.execute!({ conversation: ID }, { toolCallId: 't1', messages: [] });

        expect(ctx.ledger.repos).toEqual(['github.com/acme/app', 'github.com/acme/lib']);
        expect(ctx.ledger.entries).toEqual([
            expect.objectContaining({ type: 'search', tool: 'read_conversation', query: ID }),
        ]);
    });

    it('returns errors as text', async () => {
        const ctx = createContext();
        const readTool = createReadConversationTool(ctx, vi.fn());
        const result = await readTool.execute!({ conversation: 'nope' }, { toolCallId: 't1', messages: [] });
        expect(result).toMatchObject({ metadata: { error: true } });
        expect(ctx.ledger.entries).toEqual([]);
    });
});

describe('formatConversation', () => {
    it('truncates long answers', () => {
        const long = { ...conversation, questions: [{ ...conversation.questions[0], answer: 'x'.repeat(7_000) }] };
        expect(formatConversation(long)).toContain('answer truncated, 1000 more characters');
    });

    it('keeps the most recent turns of long conversations', () => {
        const questions = Array.from({ length: 6 }, (_, index) => ({
            ...conversation.questions[0],
            id: `q-${index}`,
            index,
            question: `Question number ${index + 1}`,
            answer: `answer-${index + 1} ` + 'y'.repeat(5_000),
        }));
        const output = formatConversation({ ...conversation, questions });
        // The last turns are kept in full; the earliest are listed by their question.
        expect(output).toContain('answer-6 ');
        expect(output).toContain('answer-5 ');
        expect(output).not.toContain('answer-1 ');
        expect(output).toContain('<omitted_turns>');
        expect(output).toContain('- 1. Question number 1');
        expect(output.length).toBeLessThan(MAX_TOOL_OUTPUT_CHARS);
        expect(output.trim().endsWith('read a file yourself before citing it.')).toBe(true);
    });

    it('does not omit anything from short conversations', () => {
        expect(formatConversation(conversation)).not.toContain('<omitted_turns>');
    });
});
