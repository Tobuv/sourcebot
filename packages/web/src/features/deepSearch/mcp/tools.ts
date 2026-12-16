import 'server-only';
import _dedent from "dedent";
import { z } from "zod";
import type { ToolDefinition } from "@/features/tools/types";
import { isServiceError } from "@/lib/utils";
import type { ServiceError } from "@/lib/serviceError";
import { __unsafePrisma } from "@/prisma";
import { CODE_FINDER_TOOL_NAME, codeFinderInputSchema, type CodeFinderMetadata } from "../codeFinder/types";
import { runStandaloneCodeFinder } from "../codeFinder/standalone.server";
import { parseConversationRef } from "../conversationReader/types";
import { deepSearchModes } from "../types";
import { addQuestion, createConversation, getConversation, listConversations } from "../service";
import { formatConversationForMcp, formatConversationListForMcp, formatDeepSearchResult } from "./format";
import { waitForQuestion } from "./wait";

const dedent = _dedent.withOptions({ alignValues: true });

export const DEEPSEARCH_TOOL_NAME = 'deepsearch';
export const DEEPSEARCH_READ_TOOL_NAME = 'deepsearch_read';
export const DEEPSEARCH_LIST_TOOL_NAME = 'deepsearch_list';

/** How long the `deepsearch` tool waits for an answer before returning the conversation id. */
export const DEEPSEARCH_WAIT_MS = 50_000;

const unwrap = <T>(result: T | ServiceError): T => {
    if (isServiceError(result)) {
        throw new Error(result.message);
    }
    return result;
};

const resolveOwnConversationId = (value: string) => {
    const ref = parseConversationRef(value);
    if (!ref) {
        throw new Error(`"${value}" is not a Deep Search conversation URL or id.`);
    }
    if ('shareToken' in ref) {
        throw new Error('Follow-up questions can only be asked in your own conversations, not through a share link. Start a new conversation instead.');
    }
    return ref.conversationId;
};

const deepSearchInputSchema = z.object({
    question: z.string().trim().min(1).max(20_000).describe("The question to research, in natural language. Be detailed and specific: what you want to know, which parts of the code are relevant, and what form the answer should take."),
    conversation: z.string().optional().describe("Ask a follow-up question in an existing conversation of yours: its id or URL (as returned by a previous `deepsearch` call). Omit to start a new conversation."),
    repos: z.array(z.string()).optional().describe("Repositories to limit a new conversation to (names as returned by list_repos, e.g. `github.com/org/repo`). Defaults to every repository you can access. Ignored for follow-ups."),
    wait: z.boolean().default(true).describe(`Whether to wait (up to about ${DEEPSEARCH_WAIT_MS / 1000} seconds) for the answer. When the research takes longer, the conversation id is returned and \`${DEEPSEARCH_READ_TOOL_NAME}\` gets the answer later.`),
    mode: z.enum(deepSearchModes).default('standard').describe("`deep` gives the research a much larger budget (it can take up to a few hours) and lets it run a batch of sub-agents, e.g. one per repository, for questions that need a judgment on each of many repositories. Large batches wait for the user's approval in the web app. Use `deep` only when the user asks for it or a standard search cannot cover the scope; it requires the deep mode permission."),
});

export const deepSearchDefinition: ToolDefinition<typeof DEEPSEARCH_TOOL_NAME, typeof deepSearchInputSchema.shape, { conversationId: string, state: string }> = {
    name: DEEPSEARCH_TOOL_NAME,
    title: 'Deep Search',
    description: dedent`
        Asks Deep Search, an AI research agent that searches, reads and analyzes code across the organization's repositories (including history and other branches) and answers with citations to the exact files and lines.
        Use it for questions that need investigation across many files or repositories: how something works end to end, where and why something is done, impact of a change, inventories ("which services use X"), or comparisons. For a single lookup, the search and read tools are faster.
        Research typically takes 1–5 minutes. The tool waits about ${DEEPSEARCH_WAIT_MS / 1000} seconds; if the answer is not ready, it returns the conversation id and you can call \`${DEEPSEARCH_READ_TOOL_NAME}\` later. Every call counts towards the user's Deep Search usage.
    `,
    inputSchema: deepSearchInputSchema,
    isReadOnly: false,
    isIdempotent: false,
    execute: async ({ question, conversation: conversationRef, repos, wait, mode }) => {
        const deadline = Date.now() + DEEPSEARCH_WAIT_MS;
        const started = conversationRef
            ? unwrap(await addQuestion(resolveOwnConversationId(conversationRef), { question, mode }, { source: 'mcp' }))
            : unwrap(await createConversation({ question, repos, mode }, { source: 'mcp' }));

        const latest = started.questions[started.questions.length - 1];
        if (wait && latest) {
            await waitForQuestion(latest.id, deadline, async (id) =>
                (await __unsafePrisma.deepSearchQuestion.findUnique({ where: { id }, select: { state: true } }))?.state);
        }
        const conversation = unwrap(await getConversation({ conversationId: started.id }));
        const state = conversation.questions[conversation.questions.length - 1]?.state ?? 'QUEUED';
        return {
            output: formatDeepSearchResult(conversation),
            metadata: { conversationId: conversation.id, state },
        };
    },
};

const deepSearchReadInputSchema = z.object({
    conversation: z.string().min(1).describe("The conversation to read: its id, its URL (…/deepsearch/<id>) or a share link (…/deepsearch/shared/<token>)."),
});

export const deepSearchReadDefinition: ToolDefinition<typeof DEEPSEARCH_READ_TOOL_NAME, typeof deepSearchReadInputSchema.shape, { conversationId: string }> = {
    name: DEEPSEARCH_READ_TOOL_NAME,
    title: 'Read Deep Search conversation',
    description: dedent`
        Reads a Deep Search conversation: every question with its answer (as markdown with links to the cited code), exported files and the sources consulted. Shows the progress of questions that are still being researched.
        Use it to get the answer of a \`${DEEPSEARCH_TOOL_NAME}\` call that was still running, or to read a conversation someone linked to.
    `,
    inputSchema: deepSearchReadInputSchema,
    isReadOnly: true,
    isIdempotent: true,
    execute: async ({ conversation: value }) => {
        const ref = parseConversationRef(value);
        if (!ref) {
            throw new Error(`"${value}" is not a Deep Search conversation URL, share link or id.`);
        }
        const result = await getConversation(ref);
        if (isServiceError(result)) {
            // Do not reveal whether a conversation exists to callers who cannot see it.
            throw new Error(result.statusCode === 404 || result.statusCode === 403
                ? `Conversation "${value}" was not found or you do not have access to it.`
                : result.message);
        }
        return {
            output: formatConversationForMcp(result),
            metadata: { conversationId: result.id },
        };
    },
};

const deepSearchListInputSchema = z.object({
    query: z.string().trim().min(3).optional().describe("Only list conversations whose title, questions or answers contain this text (at least 3 characters)."),
    limit: z.number().int().min(1).max(50).default(20).describe("Maximum number of conversations to return (1–50)."),
});

export const deepSearchListDefinition: ToolDefinition<typeof DEEPSEARCH_LIST_TOOL_NAME, typeof deepSearchListInputSchema.shape, { count: number }> = {
    name: DEEPSEARCH_LIST_TOOL_NAME,
    title: 'List Deep Search conversations',
    description: `Lists your own Deep Search conversations, most recently updated first, optionally filtered by text. Use \`${DEEPSEARCH_READ_TOOL_NAME}\` to read one.`,
    inputSchema: deepSearchListInputSchema,
    isReadOnly: true,
    isIdempotent: true,
    execute: async ({ query, limit }) => {
        const { conversations } = unwrap(await listConversations({ query, limit }));
        return {
            output: formatConversationListForMcp(conversations, query),
            metadata: { count: conversations.length },
        };
    },
};

export const codeFinderDefinition: ToolDefinition<typeof CODE_FINDER_TOOL_NAME, typeof codeFinderInputSchema.shape, CodeFinderMetadata> = {
    name: CODE_FINDER_TOOL_NAME,
    title: 'Code finder',
    description: dedent`
        Locates code in ONE repository with a fast AI sub-agent, which runs several searches and reads files on its own and returns a short summary with the relevant file locations (paths and line ranges).
        Use it when you need to find where something is implemented, defined, configured or used and expect several searches to be needed. It does not explain code: read the returned locations before relying on them. Each call counts (with a reduced weight) towards the user's Deep Search usage.
    `,
    inputSchema: codeFinderInputSchema,
    isReadOnly: true,
    isIdempotent: false,
    execute: async (input) => unwrap(await runStandaloneCodeFinder(input, { source: 'mcp' })),
};

