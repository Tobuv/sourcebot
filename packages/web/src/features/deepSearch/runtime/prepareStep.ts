import type { ModelMessage, ToolResultPart } from "ai";
import { createCachingPrepareStep, PromptCacheStrategy } from "@/features/agentKit/promptCaching";
import type { Budget } from "./budget";

/** Rough token estimate (≈4 characters per token). */
export const estimateTokens = (messages: ModelMessage[]) =>
    Math.ceil(JSON.stringify(messages).length / 4);

export const COMPACTED_TOOL_OUTPUT_PREFIX = '[Compacted]';

/**
 * Replaces the output of every tool result except those in the last
 * `keepRecent` messages with a short placeholder. The sources the tools
 * returned are already recorded in the ledger, so the model can re-read a file
 * if it needs the content again.
 */
export const compactToolResults = (messages: ModelMessage[], keepRecent: number): ModelMessage[] => {
    const cutoff = messages.length - keepRecent;
    return messages.map((message, index) => {
        if (index >= cutoff || message.role !== 'tool') {
            return message;
        }
        return {
            ...message,
            content: message.content.map((part) => {
                if (part.type !== 'tool-result') {
                    return part;
                }
                const original = JSON.stringify(part.output);
                if (original.includes(COMPACTED_TOOL_OUTPUT_PREFIX) || original.length < 1000) {
                    return part;
                }
                const compacted: ToolResultPart = {
                    ...part,
                    output: {
                        type: 'text',
                        value: `${COMPACTED_TOOL_OUTPUT_PREFIX} The output of this \`${part.toolName}\` call (${original.length} characters) was removed to save context. Repeat the call (or read the relevant file) if you need its content again.`,
                    },
                };
                return compacted;
            }),
        };
    });
};

export const ANSWER_NOW_MESSAGE = 'The research budget for this question is nearly exhausted. Stop calling tools and write the final answer now, based on what you have found. Clearly state anything you could not verify or cover.';

type CreatePrepareStepOptions = {
    budget: Budget;
    cacheStrategy?: PromptCacheStrategy;
    /** Context size (estimated tokens) above which older tool results are compacted. */
    compactionThresholdTokens: number;
    /** Number of most recent messages that are never compacted. */
    keepRecentMessages?: number;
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
            current = compactToolResults(current, keepRecentMessages);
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
