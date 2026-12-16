import { z } from "zod";
import { searchScopeSchema } from "@/features/deepSearch/message/types";
import { deepSearchErrorCodes, deepSearchModes, mentionSchema } from "./types";
import { ACTIVE_QUESTION_STATES, TERMINAL_QUESTION_STATES } from "./constants";
import {
    FANOUT_BATCH_STATES,
    FANOUT_DECISIONS,
    FANOUT_ITEM_STATES,
    FANOUT_OUTCOMES,
    FANOUT_TOOL_MODES,
    type FanoutBatchSummary,
} from "./fanout/types";

export const questionStateSchema = z.enum([...ACTIVE_QUESTION_STATES, ...TERMINAL_QUESTION_STATES])
    .describe("QUEUED: waiting to start. PROCESSING: being researched. WAITING: paused until a batch of sub-tasks (deep mode) finishes. AWAITING_APPROVAL: paused until the owner approves a batch of sub-tasks. COMPLETED, ERROR, CANCELED: finished.");

const modeSchema = z.enum(deepSearchModes)
    .describe("`deep` gives the agent a much larger budget for thorough research of large scopes, and lets it run batches of sub-agents (e.g. one per repository) that may need the owner's approval. Requires the deep mode permission. Defaults to `standard`.");

export const createConversationRequestSchema = z.object({
    question: z.string().trim().min(1).max(20_000).describe("The question to research. Be detailed and specific."),
    searchScopes: z.array(searchScopeSchema).optional().describe("Repositories and search contexts to limit the research to. Defaults to every repository you can access."),
    repos: z.array(z.string()).optional().describe("Shorthand for repository search scopes (repository names, e.g. `github.com/org/repo`)."),
    mentions: z.array(mentionSchema).optional().describe("Repositories and files @-mentioned in the question."),
    languageModelKey: z.string().optional().describe("The language model to use. Defaults to the model of your most recent conversation, or else the configured Deep Search model."),
    mode: modeSchema.optional(),
});
export type CreateConversationRequest = z.infer<typeof createConversationRequestSchema>;

export const addQuestionRequestSchema = z.object({
    question: z.string().trim().min(1).max(20_000).describe("The follow-up question."),
    mentions: z.array(mentionSchema).optional(),
    mode: modeSchema.optional(),
});
export type AddQuestionRequest = z.infer<typeof addQuestionRequestSchema>;

export const listConversationsQuerySchema = z.object({
    query: z.string().min(3).optional().describe("Text matched against titles, questions and answers (at least 3 characters)."),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    cursor: z.string().optional().describe("Return conversations updated before the conversation with this id."),
});
export type ListConversationsQuery = z.infer<typeof listConversationsQuerySchema>;

const ledgerEntrySchema = z.discriminatedUnion('type', [
    z.object({
        type: z.literal('search'),
        tool: z.string(),
        query: z.string(),
        repo: z.string().optional(),
        resultCount: z.number().optional(),
        resultRepos: z.array(z.string()).optional().describe('Repositories that appeared in the results.'),
    }),
    z.object({
        type: z.literal('file'),
        repo: z.string(),
        path: z.string(),
        revision: z.string(),
        name: z.string(),
    }),
]);

export const artifactSchema = z.object({
    id: z.string(),
    name: z.string(),
    mimeType: z.string(),
    size: z.number(),
    url: z.string(),
});

const fanoutItemSchema = z.object({
    index: z.number(),
    key: z.string(),
    repo: z.string().optional(),
    state: z.enum(FANOUT_ITEM_STATES),
    report: z.object({
        outcome: z.enum(FANOUT_OUTCOMES),
        fields: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])),
        evidence: z.array(z.object({
            path: z.string(),
            startLine: z.number().optional(),
            endLine: z.number().optional(),
            note: z.string().optional(),
            verified: z.boolean().describe('Whether the sub-agent read this file.'),
        })),
        notes: z.string().optional(),
    }).optional().describe("What the item's sub-agent reported."),
    error: z.string().optional(),
});

const fanoutBatchSchema = z.object({
    id: z.string(),
    toolCallId: z.string(),
    description: z.string(),
    task: z.string().describe('The instructions given to the sub-agent of each item.'),
    outputFields: z.array(z.object({ name: z.string(), description: z.string() })),
    tools: z.enum(FANOUT_TOOL_MODES),
    state: z.enum(FANOUT_BATCH_STATES),
    totalItems: z.number(),
    finishedItems: z.number(),
    failedItems: z.number(),
    pilotItems: z.number(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    startedAt: z.string().optional(),
    pilot: z.object({
        items: z.array(fanoutItemSchema),
        estimate: z.object({
            remainingItems: z.number(),
            tokensPerItem: z.number(),
            tokens: z.number(),
            cost: z.array(z.object({ currency: z.string(), amount: z.number() })),
            durationMs: z.number(),
            quota: z.number().describe('How much the remaining items count towards your quota.'),
        }).optional().describe('What running the remaining items is expected to take.'),
        previousItems: z.number().optional().describe("Items run by the question's earlier batches, when this batch awaits approval before any of its items runs."),
    }).optional().describe('While the batch awaits approval: the results of its pilot items (none when it awaits approval before running).'),
}) satisfies z.ZodType<FanoutBatchSummary>;

export const questionSchema = z.object({
    id: z.string(),
    index: z.number(),
    question: z.string(),
    mentions: z.array(mentionSchema),
    state: questionStateSchema,
    mode: z.enum(deepSearchModes),
    error: z.object({
        code: z.enum(deepSearchErrorCodes),
        message: z.string(),
        retryAfter: z.string().optional(),
    }).optional(),
    answer: z.string().optional().describe("The answer (markdown). Present once the question is completed."),
    sources: z.array(ledgerEntrySchema).describe("The searches performed and files read while researching."),
    artifacts: z.array(artifactSchema),
    stepCount: z.number(),
    usage: z.object({
        inputTokens: z.number(),
        outputTokens: z.number(),
    }),
    source: z.string(),
    createdAt: z.string(),
    startedAt: z.string().optional(),
    finishedAt: z.string().optional(),
    fanout: z.array(fanoutBatchSchema).optional()
        .describe("Batches of sub-tasks (deep mode) that are running or await approval. A batch in state AWAITING_APPROVAL waits for the owner's decision (see POST /api/v1/deepsearch/conversations/{id}/approval), with the results of the pilot items it ran first (none for small batches, which wait before any item runs)."),
    /** UI message parts. Only included when requested (used by the web app). */
    messages: z.array(z.unknown()).optional(),
});
export type QuestionResponse = z.infer<typeof questionSchema>;

export const fanoutApprovalRequestSchema = z.object({
    decision: z.enum(FANOUT_DECISIONS).describe("`continue`: run the remaining items of the batch. `adjust`: do not run them; the agent reads your comment and continues (e.g. with a corrected batch). `skip`: do not run them; the agent continues with the pilot's results."),
    comment: z.string().trim().max(4_000).optional().describe('What to change. Required with `adjust`.'),
});
export type FanoutApprovalRequest = z.infer<typeof fanoutApprovalRequestSchema>;

export const fanoutApprovalResponseSchema = z.object({
    batchId: z.string(),
    decision: z.enum(FANOUT_DECISIONS),
});
export type FanoutApprovalResponse = z.infer<typeof fanoutApprovalResponseSchema>;

export const conversationSchema = z.object({
    id: z.string(),
    title: z.string().optional(),
    url: z.string(),
    shareUrl: z.string().optional(),
    isOwner: z.boolean(),
    searchScopes: z.array(searchScopeSchema),
    languageModelKey: z.string().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
    questions: z.array(questionSchema),
});
export type ConversationResponse = z.infer<typeof conversationSchema>;

export const conversationSummarySchema = z.object({
    id: z.string(),
    title: z.string().optional(),
    url: z.string(),
    latestQuestion: z.string().optional(),
    latestState: questionStateSchema.optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
});
export type ConversationSummary = z.infer<typeof conversationSummarySchema>;

export const listConversationsResponseSchema = z.object({
    conversations: z.array(conversationSummarySchema),
    nextCursor: z.string().optional(),
});
