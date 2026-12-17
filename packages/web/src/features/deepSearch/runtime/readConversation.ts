import { tool } from "ai";
import _dedent from "dedent";
import type { ToolResult } from "@/features/tools/types";
import type { ServiceError } from "@/lib/serviceError";
import { isServiceError } from "@/lib/utils";
import {
    ConversationRef,
    parseConversationRef,
    READ_CONVERSATION_TOOL_NAME,
    ReadConversationInput,
    readConversationInputSchema,
    ReadConversationMetadata,
} from "../conversationReader/types";
import type { ConversationResponse } from "../schemas";
import type { LedgerEntry } from "../types";
import type { RunContext } from "./context";
import { getLedgerRepos } from "./ledger";
import { withToolMiddleware } from "./toolMiddleware";

const dedent = _dedent.withOptions({ alignValues: true });

const MAX_ANSWER_CHARS = 6_000;
const MAX_FILES_PER_QUESTION = 30;
/**
 * Budget for the turns of a conversation, below the tool output limit
 * (MAX_TOOL_OUTPUT_CHARS) so that the output is never cut off at the end,
 * where the most recent turns are.
 */
export const MAX_CONVERSATION_TURNS_CHARS = 16_000;
/** How much of an omitted question is shown. */
const OMITTED_QUESTION_PREVIEW_CHARS = 150;

export type ConversationLoader = (ref: ConversationRef) => Promise<ConversationResponse | ServiceError>;

const defaultLoader: ConversationLoader = async (ref) => {
    // Loaded lazily: the service pulls in the queue and Redis.
    const { getConversation } = await import("../service");
    return getConversation('conversationId' in ref ? { conversationId: ref.conversationId } : { shareToken: ref.shareToken });
};

const truncate = (text: string, maxChars: number) =>
    text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n[… answer truncated, ${text.length - maxChars} more characters]`;

/**
 * Formats a conversation for the model: every question with its answer and
 * the files that answer was based on.
 */
export const formatConversation = (conversation: ConversationResponse) => {
    const turns = conversation.questions.map((question, index) => {
        const sources = (question.sources ?? []) as LedgerEntry[];
        const files = sources.filter((entry) => entry.type === 'file');
        const fileLines = files.slice(0, MAX_FILES_PER_QUESTION).map((file) => `- ${file.repo}${file.revision && file.revision !== 'HEAD' ? `@${file.revision}` : ''}::${file.path}`);
        if (files.length > MAX_FILES_PER_QUESTION) {
            fileLines.push(`- … and ${files.length - MAX_FILES_PER_QUESTION} more`);
        }
        const answer = question.answer
            ? truncate(question.answer, MAX_ANSWER_CHARS)
            : question.state === 'ERROR'
                ? `(no answer: the research failed${question.error ? ` — ${question.error.message}` : ''})`
                : question.state === 'CANCELED'
                    ? '(no answer: the research was canceled)'
                    : '(no answer yet: the research is still running)';

        return [
            `<turn index="${index + 1}" state="${question.state}">`,
            `<question>\n${question.question}\n</question>`,
            `<answer>\n${answer}\n</answer>`,
            ...(fileLines.length > 0 ? [`<files_read>\n${fileLines.join('\n')}\n</files_read>`] : []),
            `</turn>`,
        ].join('\n');
    });

    // Keep the most recent turns that fit; older ones are listed by their question only.
    let firstKept = turns.length - 1;
    let size = turns[firstKept]?.length ?? 0;
    while (firstKept > 0 && size + turns[firstKept - 1].length + 2 <= MAX_CONVERSATION_TURNS_CHARS) {
        firstKept -= 1;
        size += turns[firstKept].length + 2;
    }
    const omitted = conversation.questions.slice(0, Math.max(0, firstKept)).map((question, index) => {
        const text = question.question.replace(/\s+/g, ' ').trim();
        const preview = text.length > OMITTED_QUESTION_PREVIEW_CHARS ? `${text.slice(0, OMITTED_QUESTION_PREVIEW_CHARS)}…` : text;
        return `- ${index + 1}. ${preview}`;
    });
    const omittedNote = omitted.length > 0
        ? `<omitted_turns>\nThe answers to the ${omitted.length} earliest question(s) are omitted to save context:\n${omitted.join('\n')}\n</omitted_turns>\n\n`
        : '';

    return dedent`
        Conversation "${conversation.title ?? 'Untitled'}" (${conversation.url}), ${conversation.questions.length} question(s):

    ` + '\n' + omittedNote + turns.slice(Math.max(0, firstKept)).join('\n\n') + '\n\n' + dedent`
        This is an earlier Deep Search conversation, not your own research. Its answers may be outdated: verify the claims you rely on, and read a file yourself before citing it.
    `;
};

/**
 * Reads another Deep Search conversation that the user referenced. Access is
 * checked as the asking user, exactly as if they opened the conversation.
 */
export const runReadConversation = async (
    input: ReadConversationInput,
    ctx: RunContext,
    load: ConversationLoader = defaultLoader,
): Promise<ToolResult<ReadConversationMetadata>> => {
    const ref = parseConversationRef(input.conversation);
    if (!ref) {
        throw new Error(`"${input.conversation}" is not a Deep Search conversation URL, share link or id`);
    }
    if ('conversationId' in ref && ref.conversationId === ctx.conversationId) {
        return {
            output: 'This is the current conversation: its earlier questions and answers are already part of your context.',
            metadata: { conversationId: ref.conversationId, questionCount: 0, repos: [] },
        };
    }

    const conversation = await load(ref);
    if (isServiceError(conversation)) {
        // Do not reveal whether the conversation exists.
        throw new Error('The conversation was not found or the user does not have access to it');
    }

    const repos = getLedgerRepos(conversation.questions.flatMap((question) => (question.sources ?? []) as LedgerEntry[]));
    return {
        output: formatConversation(conversation),
        metadata: {
            conversationId: conversation.id,
            title: conversation.title,
            url: conversation.url,
            path: 'shareToken' in ref ? `/deepsearch/shared/${ref.shareToken}` : `/deepsearch/${conversation.id}`,
            questionCount: conversation.questions.length,
            repos,
        },
    };
};

export const createReadConversationTool = (ctx: RunContext, load?: ConversationLoader) => {
    const execute = withToolMiddleware<ReadConversationInput>(
        READ_CONVERSATION_TOOL_NAME,
        (input) => runReadConversation(input, ctx, load),
        ctx,
    );

    return tool({
        title: 'Read conversation',
        description: dedent`
            Reads another Deep Search conversation: its questions, answers and the files each answer was based on.
            Use it when the user's question references a Deep Search conversation by URL (…/deepsearch/<id>) or share link (…/deepsearch/shared/<token>), e.g. "continue the analysis from <url>". Do not use it for the current conversation.
        `,
        inputSchema: readConversationInputSchema,
        execute: async (input) => (await execute(input)) as ToolResult<ReadConversationMetadata>,
        toModelOutput: ({ output }) => ({
            type: "content",
            value: [{ type: "text", text: output.output }],
        }),
    });
};
