import { describe, expect, test } from 'vitest';
import { tool } from 'ai';
import { z } from 'zod';
import type { DeepSearchMessage } from '../types';
import {
    applyToolCallResults,
    countToolCalls,
    findPendingToolCalls,
    prepareResumedMessage,
    toResumeModelMessages,
} from './resume';

type Parts = DeepSearchMessage['parts'];

const message = (parts: unknown[]): DeepSearchMessage => ({ id: 'm1', role: 'assistant', parts: parts as Parts });

const grep = (toolCallId: string, state: string, extra: object = {}) => ({
    type: 'tool-grep',
    toolCallId,
    state,
    input: { pattern: 'TODO' },
    ...(state === 'output-available' ? { output: { output: `matches of ${toolCallId}`, metadata: {} } } : {}),
    ...extra,
});
const fanOut = (toolCallId: string) => ({ type: 'tool-fan_out', toolCallId, state: 'input-available', input: { items: ['a', 'b'] } });
const text = (value: string, state: 'streaming' | 'done' = 'done') => ({ type: 'text', text: value, state });
const source = { type: 'data-source', data: { type: 'file', repo: 'r', path: 'p', revision: 'HEAD', name: 'p' } };

const isPausingTool = (name: string) => name === 'fan_out';

describe('findPendingToolCalls', () => {
    test('returns calls whose input is complete but that have no result', () => {
        const pending = findPendingToolCalls(message([
            { type: 'step-start' },
            grep('c1', 'output-available'),
            grep('c2', 'input-available'),
            grep('c3', 'input-streaming'),
            fanOut('c4'),
        ]));
        expect(pending).toEqual([
            { toolCallId: 'c2', toolName: 'grep', input: { pattern: 'TODO' } },
            { toolCallId: 'c4', toolName: 'fan_out', input: { items: ['a', 'b'] } },
        ]);
        expect(findPendingToolCalls(undefined)).toEqual([]);
    });
});

describe('prepareResumedMessage', () => {
    test('keeps finished steps and drops the source parts', () => {
        const prepared = prepareResumedMessage(message([
            { type: 'step-start' },
            text('Let me search.'),
            grep('c1', 'output-available'),
            { type: 'step-start' },
            grep('c2', 'output-error', { errorText: 'boom' }),
            source,
        ]), { isPausingTool });
        expect(prepared.droppedIncompleteStep).toBe(false);
        expect(prepared.message.parts.map((part) => part.type)).toEqual(['step-start', 'text', 'tool-grep', 'step-start', 'tool-grep']);
    });

    test('drops the last step while its text was still streaming', () => {
        const prepared = prepareResumedMessage(message([
            { type: 'step-start' },
            grep('c1', 'output-available'),
            { type: 'step-start' },
            text('The answer is', 'streaming'),
        ]), { isPausingTool });
        expect(prepared.droppedIncompleteStep).toBe(true);
        expect(prepared.message.parts.map((part) => part.type)).toEqual(['step-start', 'tool-grep']);
    });

    test('drops the last step when a tool was still running', () => {
        const prepared = prepareResumedMessage(message([
            { type: 'step-start' },
            grep('c1', 'output-available'),
            { type: 'step-start' },
            grep('c2', 'output-available'),
            grep('c3', 'input-available'),
        ]), { isPausingTool });
        expect(prepared.droppedIncompleteStep).toBe(true);
        expect(prepared.message.parts).toHaveLength(2);
    });

    test('keeps the call of a pausing tool, which has no result until the run resumes', () => {
        const prepared = prepareResumedMessage(message([
            { type: 'step-start' },
            grep('c1', 'output-available'),
            fanOut('c2'),
        ]), { isPausingTool });
        expect(prepared.droppedIncompleteStep).toBe(false);
        expect(findPendingToolCalls(prepared.message).map((call) => call.toolCallId)).toEqual(['c2']);
    });

    test('drops everything when the first step was interrupted', () => {
        const prepared = prepareResumedMessage(message([text('Let me', 'streaming')]), { isPausingTool });
        expect(prepared.droppedIncompleteStep).toBe(true);
        expect(prepared.message.parts).toEqual([]);
    });
});

describe('applyToolCallResults', () => {
    test('fills in outputs and errors of pending calls only', () => {
        const updated = applyToolCallResults(message([
            grep('c1', 'output-available'),
            fanOut('c2'),
            fanOut('c3'),
            fanOut('c4'),
        ]), new Map([
            ['c1', { type: 'output' as const, output: 'ignored' }],
            ['c2', { type: 'output' as const, output: { done: 2 } }],
            ['c3', { type: 'error' as const, errorText: 'Too many items' }],
        ]));
        expect(updated.parts[0]).toMatchObject({ state: 'output-available', output: { output: 'matches of c1' } });
        expect(updated.parts[1]).toMatchObject({ state: 'output-available', output: { done: 2 } });
        expect(updated.parts[2]).toMatchObject({ state: 'output-error', errorText: 'Too many items' });
        expect(updated.parts[3]).toMatchObject({ state: 'input-available' });
    });
});

describe('countToolCalls', () => {
    test('counts the calls of a tool', () => {
        const value = message([grep('c1', 'output-available'), grep('c2', 'output-error'), fanOut('c3')]);
        expect(countToolCalls(value, 'grep')).toBe(2);
        expect(countToolCalls(value, 'fan_out')).toBe(1);
        expect(countToolCalls(undefined, 'grep')).toBe(0);
    });
});

describe('toResumeModelMessages', () => {
    const tools = {
        grep: tool({
            inputSchema: z.object({ pattern: z.string() }),
            execute: async () => ({ output: '', metadata: {} }),
            toModelOutput: ({ output }) => ({ type: 'text', value: `converted: ${output.output}` }),
        }),
        fan_out: tool({ inputSchema: z.object({ items: z.array(z.string()) }) }),
    };

    test('replays the steps as tool calls and results converted like during the run', async () => {
        const messages = await toResumeModelMessages(message([
            { type: 'step-start' },
            text('Searching.'),
            grep('c1', 'output-available'),
            { type: 'step-start' },
            { ...fanOut('c2'), state: 'output-available', output: 'batch done' },
            source,
        ]), tools);
        expect(messages.map((item) => item.role)).toEqual(['assistant', 'tool', 'assistant', 'tool']);
        expect(messages[0].content).toEqual([
            { type: 'text', text: 'Searching.' },
            expect.objectContaining({ type: 'tool-call', toolCallId: 'c1', toolName: 'grep', input: { pattern: 'TODO' } }),
        ]);
        expect(messages[1].content).toEqual([
            expect.objectContaining({ type: 'tool-result', toolCallId: 'c1', output: { type: 'text', value: 'converted: matches of c1' } }),
        ]);
        expect(messages[3].content).toEqual([
            expect.objectContaining({ type: 'tool-result', toolCallId: 'c2', output: { type: 'text', value: 'batch done' } }),
        ]);
    });

    test('leaves out calls without result and empty messages', async () => {
        const messages = await toResumeModelMessages(message([
            { type: 'step-start' },
            text('Searching.'),
            fanOut('c1'),
        ]), tools);
        expect(messages).toHaveLength(1);
        expect(messages[0].content).toEqual([{ type: 'text', text: 'Searching.' }]);
        expect(await toResumeModelMessages(message([{ type: 'step-start' }]), tools)).toEqual([]);
        expect(await toResumeModelMessages(undefined, tools)).toEqual([]);
    });
});
