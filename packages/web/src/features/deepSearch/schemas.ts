import { z } from "zod";
import { searchScopeSchema } from "@/features/deepSearch/message/types";
import { deepSearchErrorCodes, mentionSchema } from "./types";

export const questionStateSchema = z.enum(['QUEUED', 'PROCESSING', 'COMPLETED', 'ERROR', 'CANCELED']);

export const createConversationRequestSchema = z.object({
    question: z.string().trim().min(1).max(20_000).describe("The question to research. Be detailed and specific."),
    searchScopes: z.array(searchScopeSchema).optional().describe("Repositories and search contexts to limit the research to. Defaults to every repository you can access."),
    repos: z.array(z.string()).optional().describe("Shorthand for repository search scopes (repository names, e.g. `github.com/org/repo`)."),
    mentions: z.array(mentionSchema).optional().describe("Repositories and files @-mentioned in the question."),
    languageModelKey: z.string().optional().describe("The language model to use. Defaults to the model of your most recent conversation, or else the configured Deep Search model."),
});
export type CreateConversationRequest = z.infer<typeof createConversationRequestSchema>;

export const addQuestionRequestSchema = z.object({
    question: z.string().trim().min(1).max(20_000).describe("The follow-up question."),
    mentions: z.array(mentionSchema).optional(),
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

export const questionSchema = z.object({
    id: z.string(),
    index: z.number(),
    question: z.string(),
    mentions: z.array(mentionSchema),
    state: questionStateSchema,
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
    /** UI message parts. Only included when requested (used by the web app). */
    messages: z.array(z.unknown()).optional(),
});
export type QuestionResponse = z.infer<typeof questionSchema>;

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
