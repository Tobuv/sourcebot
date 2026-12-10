import { z } from "zod";
import type { ToolResult } from "@/features/tools/types";

export const READ_CONVERSATION_TOOL_NAME = 'read_conversation';

export const readConversationInputSchema = z.object({
    conversation: z.string().min(1).describe('The Deep Search conversation to read: its URL (…/deepsearch/<id>), its share link (…/deepsearch/shared/<token>) or its id.'),
});

export type ReadConversationInput = z.infer<typeof readConversationInputSchema>;

export type ReadConversationMetadata = {
    conversationId?: string;
    title?: string;
    url?: string;
    /** App path to open the conversation with: the share page when it was read through a share link. */
    path?: string;
    /** Number of questions in the conversation. */
    questionCount: number;
    /** Repositories the conversation's answers draw on. */
    repos: string[];
};

export type ReadConversationUITool = {
    input: ReadConversationInput;
    output: ToolResult<ReadConversationMetadata>;
};

export type ConversationRef = { conversationId: string } | { shareToken: string };

const ID_PATTERN = /^[a-z0-9]{20,40}$/i;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * Parses a conversation reference: a conversation URL, a share link or a bare
 * id. Returns undefined when the value is none of those.
 */
export const parseConversationRef = (value: string): ConversationRef | undefined => {
    const trimmed = value.trim();
    const shared = trimmed.match(/\/deepsearch\/shared\/([^/?#\s]+)/);
    if (shared) {
        return TOKEN_PATTERN.test(shared[1]) ? { shareToken: shared[1] } : undefined;
    }
    const conversation = trimmed.match(/\/deepsearch\/([^/?#\s]+)/);
    if (conversation) {
        return ID_PATTERN.test(conversation[1]) ? { conversationId: conversation[1] } : undefined;
    }
    return ID_PATTERN.test(trimmed) ? { conversationId: trimmed } : undefined;
};
