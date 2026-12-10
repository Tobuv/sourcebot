import type { SBChatMessage, SearchScope } from "@/features/deepSearch/message/types";
import { getAnswerText, truncateTitle } from "../runtime/answer";
import type { LedgerFile, Mention } from "../types";

/** The fields of an Ask chat needed to convert it. */
export type LegacyChat = {
    id: string;
    name: string | null;
    messages: unknown;
};

export type ConvertedQuestion = {
    index: number;
    text: string;
    mentions: Mention[];
    state: 'COMPLETED' | 'ERROR';
    errorCode: string | null;
    errorMessage: string | null;
    answer: string | null;
    /** Stored like a Deep Search run: the assistant message only. */
    messages: SBChatMessage[];
    sources: LedgerFile[];
    /** Repositories named by the sources; resolved to ids by the caller. */
    repoNames: string[];
    stepCount: number;
    inputTokens: number;
    outputTokens: number;
};

export type ConvertedChat = {
    title: string | null;
    searchScopes: SearchScope[];
    questions: ConvertedQuestion[];
};

export const MISSING_ANSWER_MESSAGE = 'This question was migrated from Ask without an answer.';

// Ask let users attach text files and images; Deep Search keeps only the question text.
const DROPPED_USER_PART_TYPES = new Set(['data-attachment', 'data-image', 'file']);

const isMessage = (value: unknown): value is SBChatMessage =>
    typeof value === 'object' && value !== null
    && 'role' in value && 'parts' in value && Array.isArray((value as { parts: unknown }).parts);

const fileKey = (file: LedgerFile) => `${file.repo}::${file.revision}::${file.path}`;

/**
 * Converts an Ask chat into a Deep Search conversation: each user message and
 * the assistant reply that follows it become one question. Returns undefined
 * when the chat has no questions.
 */
export const convertLegacyChat = (chat: LegacyChat): ConvertedChat | undefined => {
    const messages = Array.isArray(chat.messages) ? chat.messages.filter(isMessage) : [];

    const questions: ConvertedQuestion[] = [];
    let searchScopes: SearchScope[] | undefined;

    for (let i = 0; i < messages.length; i++) {
        const userMessage = messages[i];
        if (userMessage.role !== 'user') {
            continue;
        }
        const next = messages[i + 1];
        const assistantMessage = next?.role === 'assistant' ? next : undefined;
        if (assistantMessage) {
            i++;
        }

        const text = userMessage.parts
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n')
            .trim();
        if (!text) {
            continue;
        }

        searchScopes ??= userMessage.metadata?.selectedSearchScopes;

        // Files @-mentioned in the question are recorded as sources of the user message.
        const mentions: Mention[] = userMessage.parts
            .filter((part) => part.type === 'data-source' && part.data.type === 'file')
            .map((part) => (part as { data: LedgerFile }).data)
            .map((file) => ({ type: 'file', repo: file.repo, path: file.path, revision: file.revision }));

        const files = new Map<string, LedgerFile>();
        for (const part of assistantMessage?.parts ?? []) {
            if (part.type === 'data-source' && part.data.type === 'file') {
                const { repo, path, revision, name } = part.data;
                const file: LedgerFile = { type: 'file', repo, path, revision, name };
                files.set(fileKey(file), file);
            }
        }
        const sources = [...files.values()];

        const answer = assistantMessage ? getAnswerText(assistantMessage) : undefined;
        const metadata = assistantMessage?.metadata;

        questions.push({
            index: questions.length,
            text,
            mentions,
            state: answer ? 'COMPLETED' : 'ERROR',
            errorCode: answer ? null : 'ERROR_INTERNAL',
            errorMessage: answer ? null : MISSING_ANSWER_MESSAGE,
            answer: answer ?? null,
            messages: assistantMessage
                ? [{ ...assistantMessage, parts: assistantMessage.parts.filter((part) => !DROPPED_USER_PART_TYPES.has(part.type)) }]
                : [],
            sources,
            repoNames: [...new Set(sources.map((file) => file.repo))],
            stepCount: assistantMessage?.parts.filter((part) => part.type === 'step-start').length ?? 0,
            inputTokens: metadata?.totalInputTokens ?? 0,
            outputTokens: metadata?.totalOutputTokens ?? 0,
        });
    }

    if (questions.length === 0) {
        return undefined;
    }

    return {
        title: chat.name?.trim() || truncateTitle(questions[0].text),
        searchScopes: searchScopes ?? [],
        questions,
    };
};
