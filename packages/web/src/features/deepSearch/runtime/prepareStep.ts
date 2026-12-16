import type { ModelMessage, ToolResultPart } from "ai";
import { createCachingPrepareStep, PromptCacheStrategy } from "@/features/agentKit/promptCaching";
import type { Budget } from "./budget";
import { CODE_FINDER_TOOL_NAME } from "../codeFinder/types";
import { LOAD_SKILL_TOOL_NAME } from "@/features/skills/loadSkillTool";

/** Rough token estimate (≈4 characters per token). */
export const estimateTokens = (messages: ModelMessage[]) =>
    Math.ceil(JSON.stringify(messages).length / 4);

export const COMPACTED_TOOL_OUTPUT_PREFIX = '[Compacted]';

/** Outputs shorter than this are kept as they are. */
const MIN_COMPACTED_OUTPUT_CHARS = 1000;
/** How much of a compacted (non-file) output is kept. */
const COMPACTED_PREVIEW_LINES = 15;
const COMPACTED_PREVIEW_CHARS = 800;

/**
 * Tools whose results are never compacted: they are already short summaries
 * (code_finder) or instructions the agent must keep following (load_skill).
 */
const NEVER_COMPACTED_TOOLS = new Set([CODE_FINDER_TOOL_NAME, LOAD_SKILL_TOOL_NAME]);

/** The text of a tool result output. */
const getToolOutputText = (output: ToolResultPart['output']): string => {
    switch (output.type) {
        case 'text':
        case 'error-text':
            return output.value;
        case 'content':
            return output.value
                .map((item) => item.type === 'text' ? item.text : '')
                .join('\n');
        case 'json':
        case 'error-json':
            return JSON.stringify(output.value ?? '');
        default:
            return '';
    }
};

const READ_FILE_LINE = /^(\d+): /;

/**
 * Summarizes a tool output that is removed from the context, keeping what the
 * model needs to know what it already looked at:
 * - `read_file`: the file and the line range that was read;
 * - other tools: the first lines (e.g. the matching files of a search).
 */
export const summarizeToolOutput = (toolName: string, text: string): string => {
    const removed = `${COMPACTED_TOOL_OUTPUT_PREFIX} The full output of this \`${toolName}\` call (${text.length} characters) was removed to save context.`;

    if (toolName === 'read_file') {
        const repo = text.match(/<repo>([^<]*)<\/repo>/)?.[1];
        const path = text.match(/<path>([^<]*)<\/path>/)?.[1];
        const lineNumbers = text.split('\n')
            .map((line) => line.match(READ_FILE_LINE)?.[1])
            .filter((value): value is string => value !== undefined)
            .map(Number);
        if (path) {
            const range = lineNumbers.length > 0
                ? ` lines ${lineNumbers[0]}-${lineNumbers[lineNumbers.length - 1]}`
                : '';
            return `${removed} It contained ${repo ? `${repo}: ` : ''}${path}${range}. Read the file again (ideally only the lines you need) if you need its content.`;
        }
    }

    const lines = text.split('\n');
    let preview = lines.slice(0, COMPACTED_PREVIEW_LINES).join('\n');
    if (preview.length > COMPACTED_PREVIEW_CHARS) {
        preview = `${preview.slice(0, COMPACTED_PREVIEW_CHARS)}…`;
    }
    const omittedLines = Math.max(0, lines.length - COMPACTED_PREVIEW_LINES);
    return `${removed} Its beginning was:\n${preview}${omittedLines > 0 ? `\n… (${omittedLines} more lines)` : ''}\nRepeat the call (narrowed down if possible) if you need the rest.`;
};

/** After a compaction the context is at most this share of the threshold. */
export const COMPACTION_TARGET_RATIO = 0.6;

/**
 * Replaces the output of tool results with a short summary, oldest first,
 * until the context is estimated at `targetTokens` (all of them when no target
 * is given). Results in the last `keepRecent` messages are kept. Removing only
 * what is needed keeps the files the model read recently, which it is likely
 * still working with. The sources the tools returned are recorded in the
 * ledger, so the model can re-read a file if it needs the content again.
 */
export const compactToolResults = (
    messages: ModelMessage[],
    { keepRecent, targetTokens }: { keepRecent: number, targetTokens?: number },
    onCompacted?: (toolCallId: string) => void,
): ModelMessage[] => {
    const cutoff = messages.length - keepRecent;
    let excessTokens = targetTokens === undefined ? Infinity : estimateTokens(messages) - targetTokens;
    const result = [...messages];
    for (let index = 0; index < cutoff && excessTokens > 0; index++) {
        const message = result[index];
        if (message.role !== 'tool') {
            continue;
        }
        let changed = false;
        const content = message.content.map((part) => {
            if (excessTokens <= 0 || part.type !== 'tool-result' || NEVER_COMPACTED_TOOLS.has(part.toolName)) {
                return part;
            }
            const text = getToolOutputText(part.output);
            if (text.startsWith(COMPACTED_TOOL_OUTPUT_PREFIX) || text.length < MIN_COMPACTED_OUTPUT_CHARS) {
                return part;
            }
            const summary = summarizeToolOutput(part.toolName, text);
            // Measured like estimateTokens (JSON-encoded), so that the target is met.
            excessTokens -= (JSON.stringify(text).length - JSON.stringify(summary).length) / 4;
            changed = true;
            onCompacted?.(part.toolCallId);
            const compacted: ToolResultPart = {
                ...part,
                output: { type: 'text', value: summary },
            };
            return compacted;
        });
        if (changed) {
            result[index] = { ...message, content };
        }
    }
    return result;
};

export const ANSWER_NOW_MESSAGE = 'The research budget for this question is nearly exhausted. Stop calling tools and write the final answer now, based on what you have found. Clearly state anything you could not verify or cover.';

type CreatePrepareStepOptions = {
    budget: Budget;
    cacheStrategy?: PromptCacheStrategy;
    /** Context size (estimated tokens) above which older tool results are compacted. */
    compactionThresholdTokens: number;
    /** Number of most recent messages that are never compacted. */
    keepRecentMessages?: number;
    /** Called with each tool call whose output is removed from the context. */
    onCompacted?: (toolCallId: string) => void;
};

/**
 * Creates the `prepareStep` hook of the Deep Search agent loop:
 * 1. compacts older tool results once the context grows too large;
 * 2. forces the answer phase once the budget is nearly exhausted;
 * 3. applies prompt caching breakpoints.
 */
export const createDeepSearchPrepareStep = ({
    budget,
    cacheStrategy,
    compactionThresholdTokens,
    keepRecentMessages = 6,
    onCompacted,
}: CreatePrepareStepOptions) => {
    const applyCaching = cacheStrategy ? createCachingPrepareStep(cacheStrategy) : undefined;
    let compacted: ModelMessage[] | undefined;
    let compactedFromLength = 0;

    return ({ messages }: { messages: ModelMessage[] }) => {
        // Keep previously compacted messages stable so that prompt caching keeps working.
        let current = compacted
            ? [...compacted, ...messages.slice(compactedFromLength)]
            : messages;

        if (estimateTokens(current) > compactionThresholdTokens) {
            current = compactToolResults(current, {
                keepRecent: keepRecentMessages,
                targetTokens: Math.floor(compactionThresholdTokens * COMPACTION_TARGET_RATIO),
            }, onCompacted);
            compacted = current;
            compactedFromLength = messages.length;
        } else if (compacted) {
            compacted = current;
            compactedFromLength = messages.length;
        }

        const mustAnswer = budget.mustAnswer;
        if (mustAnswer) {
            current = [...current, { role: 'user', content: ANSWER_NOW_MESSAGE }];
        }

        const cached = applyCaching ? applyCaching({ messages: current }).messages ?? current : current;

        return {
            messages: cached,
            ...(mustAnswer ? { toolChoice: 'none' as const } : {}),
        };
    };
};
