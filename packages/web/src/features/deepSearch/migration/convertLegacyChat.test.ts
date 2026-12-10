import { describe, expect, test } from 'vitest';
import { ANSWER_TAG } from '@/features/deepSearch/message/constants';
import { convertLegacyChat, MISSING_ANSWER_MESSAGE } from './convertLegacyChat';

const file = (repo: string, path: string) => ({ type: 'file', repo, path, revision: 'HEAD', name: path.split('/').pop() });
const scope = { type: 'repo', value: 'github.com/acme/api', name: 'acme/api', codeHostType: 'github' };

describe('convertLegacyChat', () => {
    test('turns each user / assistant pair into a question', () => {
        const converted = convertLegacyChat({
            id: 'c1',
            name: null,
            messages: [
                {
                    id: 'u1', role: 'user',
                    parts: [
                        { type: 'text', text: 'Where is retry handled?' },
                        { type: 'data-source', data: file('github.com/acme/api', 'src/client.ts') },
                        { type: 'data-attachment', data: { name: 'error.log', mediaType: 'text/plain', content: 'x', size: 1 } },
                        { type: 'data-image', data: {} },
                    ],
                    metadata: { selectedSearchScopes: [scope] },
                },
                {
                    id: 'a1', role: 'assistant',
                    parts: [
                        { type: 'step-start' },
                        { type: 'tool-grep', state: 'output-available', input: {}, output: {} },
                        { type: 'data-source', data: file('github.com/acme/api', 'src/retry.ts') },
                        { type: 'data-source', data: file('github.com/acme/api', 'src/retry.ts') },
                        { type: 'step-start' },
                        { type: 'text', text: `Looking around.${ANSWER_TAG}In retry.ts.` },
                    ],
                    metadata: { totalInputTokens: 120, totalOutputTokens: 30 },
                },
                { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'And backoff?' }] },
            ],
        });

        expect(converted).toBeDefined();
        expect(converted!.title).toBe('Where is retry handled?');
        expect(converted!.searchScopes).toEqual([scope]);
        expect(converted!.questions).toHaveLength(2);

        const [first, second] = converted!.questions;
        expect(first).toMatchObject({
            index: 0,
            text: 'Where is retry handled?',
            mentions: [{ type: 'file', repo: 'github.com/acme/api', path: 'src/client.ts', revision: 'HEAD' }],
            state: 'COMPLETED',
            answer: 'In retry.ts.',
            repoNames: ['github.com/acme/api'],
            stepCount: 2,
            inputTokens: 120,
            outputTokens: 30,
        });
        // Sources are de-duplicated.
        expect(first.sources).toEqual([{ type: 'file', repo: 'github.com/acme/api', path: 'src/retry.ts', revision: 'HEAD', name: 'retry.ts' }]);
        expect(first.messages).toHaveLength(1);
        expect(first.messages[0].id).toBe('a1');

        // A question without a reply has no answer.
        expect(second).toMatchObject({ index: 1, state: 'ERROR', errorMessage: MISSING_ANSWER_MESSAGE, answer: null, messages: [] });
    });

    test('keeps the chat name as the title', () => {
        const converted = convertLegacyChat({
            id: 'c2',
            name: 'Retry logic',
            messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }],
        });
        expect(converted?.title).toBe('Retry logic');
    });

    test('skips chats without questions', () => {
        expect(convertLegacyChat({ id: 'c3', name: 'Empty', messages: [] })).toBeUndefined();
        expect(convertLegacyChat({ id: 'c4', name: null, messages: null })).toBeUndefined();
        expect(convertLegacyChat({
            id: 'c5',
            name: null,
            messages: [{ id: 'u1', role: 'user', parts: [{ type: 'data-image', data: {} }] }],
        })).toBeUndefined();
    });
});
