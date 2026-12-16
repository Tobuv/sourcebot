import { z } from "zod";
import type { SBChatMessage } from "@/features/deepSearch/message/types";
import { searchScopeSchema } from "@/features/deepSearch/message/types";
import { ACTIVE_QUESTION_STATES, TERMINAL_QUESTION_STATES } from "./constants";
import type { FanoutBatchSummary } from "./fanout/types";

export const deepSearchErrorCodes = [
    'ERROR_INTERNAL',
    'ERROR_QUOTA_EXCEEDED',
    'ERROR_ENTITLEMENT_EXCEEDED',
    'ERROR_TOKEN_LIMIT_EXCEEDED',
    'ERROR_MODEL_NOT_CONFIGURED',
] as const;
export type DeepSearchErrorCode = typeof deepSearchErrorCodes[number];

export const deepSearchQuestionSources = ['web', 'api', 'mcp', 'slack'] as const;

/**
 * The state of a question. Active states: QUEUED (waiting for a worker),
 * PROCESSING (the agent is researching), WAITING (paused until a batch of
 * sub-tasks finishes) and AWAITING_APPROVAL (paused until the user approves a
 * batch of sub-tasks).
 */
export type QuestionState = typeof ACTIVE_QUESTION_STATES[number] | typeof TERMINAL_QUESTION_STATES[number];

/** `deep`: a larger budget for long research, with batches of sub-agents (fan_out). */
export const deepSearchModes = ['standard', 'deep'] as const;
export type DeepSearchMode = typeof deepSearchModes[number];
export type DeepSearchQuestionSource = typeof deepSearchQuestionSources[number];

/**
 * A Deep Search message uses the same UI message format as the chat agent, so
 * that the existing rendering components (tool calls, references, markdown)
 * can be reused.
 */
export type DeepSearchMessage = SBChatMessage;

export const fileMentionSchema = z.object({
    type: z.literal('file'),
    repo: z.string(),
    path: z.string(),
    revision: z.string().optional(),
});
export const repoMentionSchema = z.object({
    type: z.literal('repo'),
    repo: z.string(),
});
export const mentionSchema = z.discriminatedUnion('type', [fileMentionSchema, repoMentionSchema]);
export type Mention = z.infer<typeof mentionSchema>;

export { searchScopeSchema };

/**
 * An entry in the source ledger: everything the agent looked at while
 * researching a question.
 */
export type LedgerSearch = {
    type: 'search';
    tool: string;
    /** A short, human readable description of the search (e.g. the grep pattern). */
    query: string;
    repo?: string;
    resultCount?: number;
    /** Repositories whose content appears in the results. */
    resultRepos?: string[];
};
export type LedgerFile = {
    type: 'file';
    repo: string;
    path: string;
    revision: string;
    name: string;
};
export type LedgerEntry = LedgerSearch | LedgerFile;

/**
 * Snapshot of a question that is being researched, published to subscribers
 * (SSE) while the agent runs.
 */
export type QuestionSnapshot = {
    questionId: string;
    version: number;
    state: QuestionState;
    message?: DeepSearchMessage;
    sources: LedgerEntry[];
    stepCount: number;
    errorCode?: DeepSearchErrorCode;
    errorMessage?: string;
    /** Progress of the batches of sub-agents the question waits for (deep mode). */
    fanout?: FanoutBatchSummary[];
};
