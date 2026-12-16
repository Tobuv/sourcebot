import { describe, expect, test } from 'vitest';
import type { ConversationResponse } from '../schemas';
import { formatConversationForMcp, formatConversationListForMcp, formatDeepSearchResult, formatQuestionForMcp } from './format';
import { waitForQuestion } from './wait';

type Question = ConversationResponse['questions'][number];

const question = (overrides: Partial<Question> = {}): Question => ({
    id: 'q1',
    index: 0,
    question: 'How does auth work?',
    mentions: [],
    state: 'COMPLETED',
    mode: 'standard',
    answer: 'Tokens are checked in @file:{github.com/acme/api::src/auth.ts:10-20}.',
    sources: [
        { type: 'search', tool: 'grep', query: 'auth' },
        { type: 'file', repo: 'github.com/acme/api', path: 'src/auth.ts', revision: 'main', name: 'auth.ts' },
    ],
    artifacts: [],
    stepCount: 4,
    usage: { inputTokens: 10, outputTokens: 5 },
    source: 'mcp',
    createdAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
});

const conversation = (questions: Question[]): ConversationResponse => ({
    id: 'cmconversation00000000001',
    title: 'Auth',
    url: 'https://code.example.com/deepsearch/cmconversation00000000001',
    isOwner: true,
    searchScopes: [],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    questions,
});

describe('formatQuestionForMcp', () => {
    test('turns file references into links and lists sources', () => {
        const output = formatQuestionForMcp(question(), 'https://code.example.com/deepsearch/x');
        expect(output).toContain('[auth.ts:10-20](https://code.example.com/');
        expect(output).not.toContain('@file:');
        expect(output).toContain('Sources: 1 search(es), 1 file(s) read.');
        expect(output).toContain('- github.com/acme/api/src/auth.ts');
    });

    test('explains a missing answer', () => {
        expect(formatQuestionForMcp(question({ state: 'ERROR', answer: undefined, error: { code: 'ERROR_INTERNAL', message: 'boom' } }), '')).toContain('The research failed: boom');
        expect(formatQuestionForMcp(question({ state: 'CANCELED', answer: undefined }), '')).toContain('canceled');
        expect(formatQuestionForMcp(question({ state: 'PROCESSING', answer: undefined, stepCount: 7 }), '')).toContain('in progress (7 step(s) so far)');
        expect(formatQuestionForMcp(question({ state: 'QUEUED', answer: undefined }), '')).toContain('queued');
    });

    test('lists exported files', () => {
        const output = formatQuestionForMcp(question({
            artifacts: [{ id: 'a1', name: 'todo.csv', mimeType: 'text/csv', size: 12, url: 'https://code.example.com/api/v1/deepsearch/artifacts/a1' }],
        }), '');
        expect(output).toContain('- todo.csv (text/csv, 12 bytes): https://code.example.com/api/v1/deepsearch/artifacts/a1');
    });
});

describe('formatDeepSearchResult', () => {
    test('tells how to follow up when finished', () => {
        const output = formatDeepSearchResult(conversation([question()]));
        expect(output).toContain('ID: cmconversation00000000001');
        expect(output).toContain('State: COMPLETED');
        expect(output).toContain('call `deepsearch` again');
    });

    test('tells how to poll when still running', () => {
        const output = formatDeepSearchResult(conversation([question({ state: 'PROCESSING', answer: undefined })]));
        expect(output).toContain('Call `deepsearch_read`');
    });

    test('formats only the latest question', () => {
        const output = formatDeepSearchResult(conversation([
            question({ answer: 'first answer' }),
            question({ id: 'q2', index: 1, answer: 'second answer' }),
        ]));
        expect(output).toContain('second answer');
        expect(output).not.toContain('first answer');
    });
});

describe('formatConversationForMcp', () => {
    test('includes every question', () => {
        const output = formatConversationForMcp(conversation([
            question({ question: 'first?' }),
            question({ id: 'q2', index: 1, question: 'second?', state: 'PROCESSING', answer: undefined }),
        ]));
        expect(output).toContain('## Question 1 (COMPLETED)');
        expect(output).toContain('## Question 2 (PROCESSING)');
        expect(output).toContain('second?');
    });
});

describe('formatConversationListForMcp', () => {
    test('handles empty results', () => {
        expect(formatConversationListForMcp([], 'auth')).toBe('No Deep Search conversations match "auth".');
        expect(formatConversationListForMcp([])).toBe('You have no Deep Search conversations yet.');
    });

    test('lists conversations', () => {
        const output = formatConversationListForMcp([{
            id: 'c1', title: 'Auth', url: 'https://x/deepsearch/c1', latestQuestion: 'How\n does   auth work?', latestState: 'COMPLETED',
            createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T01:00:00.000Z',
        }]);
        expect(output).toContain('- Auth (id: c1, updated 2026-12-10T01:00:00.000Z)');
        expect(output).toContain('Latest question (COMPLETED): How does auth work?');
    });
});

describe('waitForQuestion', () => {
    test('returns once the question finishes', async () => {
        const states = ['QUEUED', 'PROCESSING', 'COMPLETED'];
        let calls = 0;
        const done = await waitForQuestion('q', Date.now() + 5_000, async () => states[calls++], { intervalMs: 1 });
        expect(done).toBe(true);
        expect(calls).toBe(3);
    });

    test('gives up at the deadline', async () => {
        const done = await waitForQuestion('q', Date.now() + 30, async () => 'PROCESSING', { intervalMs: 5 });
        expect(done).toBe(false);
    });

    test('stops when the question disappears', async () => {
        expect(await waitForQuestion('q', Date.now() + 5_000, async () => undefined, { intervalMs: 1 })).toBe(true);
    });
});
