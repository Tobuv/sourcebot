import { convertToModelMessages, getToolName, isToolUIPart, type ModelMessage, type ToolSet } from "ai";
import type { DeepSearchMessage } from "../types";

type MessagePart = DeepSearchMessage['parts'][number];

/** A tool call the agent made that has no result yet. */
export type PendingToolCall = {
    toolCallId: string;
    toolName: string;
    input: unknown;
};

/** The result of a tool call, filled into a message (e.g. when a paused run resumes). */
export type ToolCallResult =
    | { type: 'output', output: unknown }
    | { type: 'error', errorText: string };

/**
 * Tool calls whose input is complete but that have no result: tools without
 * `execute` that pause the run (e.g. `fan_out`), or calls that were running
 * when the run was interrupted.
 */
export const findPendingToolCalls = (message: DeepSearchMessage | undefined): PendingToolCall[] =>
    (message?.parts ?? []).flatMap((part): PendingToolCall[] => {
        if (!isToolUIPart(part) || part.state !== 'input-available') {
            return [];
        }
        return [{ toolCallId: part.toolCallId, toolName: getToolName(part), input: part.input }];
    });

/** Whether a part of the last step is finished (fully streamed, tool answered). */
const isFinishedPart = (part: MessagePart, isPausingTool: (toolName: string) => boolean) => {
    if (part.type === 'text' || part.type === 'reasoning') {
        return part.state !== 'streaming';
    }
    if (isToolUIPart(part)) {
        switch (part.state) {
            case 'input-streaming':
                return false;
            case 'input-available':
                // A pausing tool has no result until the run resumes.
                return isPausingTool(getToolName(part));
            default:
                return true;
        }
    }
    return true;
};

/**
 * Prepares the message of an earlier run of a question to continue from:
 * - drops the `data-source` parts (they are re-added from the ledger);
 * - drops the last step if it was interrupted (text still streaming, or a
 *   tool call without result that does not pause the run), so that the agent
 *   redoes it.
 */
export const prepareResumedMessage = (
    message: DeepSearchMessage,
    { isPausingTool }: { isPausingTool: (toolName: string) => boolean },
): { message: DeepSearchMessage, droppedIncompleteStep: boolean } => {
    const parts = message.parts.filter((part) => part.type !== 'data-source');
    const lastStepStart = parts.findLastIndex((part) => part.type === 'step-start');
    const lastStep = parts.slice(lastStepStart + 1);
    if (lastStep.every((part) => isFinishedPart(part, isPausingTool))) {
        return { message: { ...message, parts }, droppedIncompleteStep: false };
    }
    return {
        message: { ...message, parts: parts.slice(0, Math.max(0, lastStepStart)) },
        droppedIncompleteStep: true,
    };
};

/** Fills in the results of tool calls (by tool call id). Other parts are unchanged. */
export const applyToolCallResults = (message: DeepSearchMessage, results: Map<string, ToolCallResult>): DeepSearchMessage => ({
    ...message,
    parts: message.parts.map((part): MessagePart => {
        if (!isToolUIPart(part) || part.state !== 'input-available') {
            return part;
        }
        const result = results.get(part.toolCallId);
        if (!result) {
            return part;
        }
        return (result.type === 'output'
            ? { ...part, state: 'output-available', output: result.output }
            : { ...part, state: 'output-error', errorText: result.errorText }) as MessagePart;
    }),
});

/** Number of calls of a tool in a message. */
export const countToolCalls = (message: DeepSearchMessage | undefined, toolName: string) =>
    (message?.parts ?? []).filter((part) => isToolUIPart(part) && getToolName(part) === toolName).length;

/**
 * Converts the message of an earlier run into the model messages to continue
 * the agent loop from. `tools` are needed to convert tool results the same way
 * as during the run (`toModelOutput`). Tool calls without result are left out.
 */
export const toResumeModelMessages = async (message: DeepSearchMessage | undefined, tools: ToolSet): Promise<ModelMessage[]> => {
    const parts = (message?.parts ?? []).filter((part) => part.type !== 'data-source');
    if (!message || parts.every((part) => part.type === 'step-start')) {
        return [];
    }
    return convertToModelMessages([{ ...message, parts }], { tools, ignoreIncompleteToolCalls: true });
};
