import { ANSWER_TAG } from "@/features/deepSearch/message/constants";
import type { DeepSearchMessage } from "../types";

const isToolPart = (type: string) => type.startsWith('tool-') || type === 'dynamic-tool';

/**
 * Extracts the final answer from the agent's message, without the answer tag.
 *
 * The answer is the text after the answer tag in the last text part. Without
 * the tag, the last text part only counts as the answer when no tool call
 * follows it: text followed by a tool call is the agent narrating its
 * research, not answering.
 */
export const getAnswerText = (message: DeepSearchMessage): string | undefined => {
    const lastTextIndex = message.parts.findLastIndex((part) => part.type === 'text');
    if (lastTextIndex === -1) {
        return undefined;
    }
    const text = (message.parts[lastTextIndex] as { text: string }).text;

    const tagIndex = text.indexOf(ANSWER_TAG);
    if (tagIndex !== -1) {
        return text.substring(tagIndex + ANSWER_TAG.length).trim() || undefined;
    }

    const hasLaterToolCall = message.parts
        .slice(lastTextIndex + 1)
        .some((part) => isToolPart(part.type));
    return hasLaterToolCall ? undefined : (text.trim() || undefined);
};

/** Shortens a question to a conversation title. */
export const truncateTitle = (text: string) => text.length > 80 ? `${text.slice(0, 77)}...` : text;
