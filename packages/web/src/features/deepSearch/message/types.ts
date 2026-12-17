import { CreateUIMessage, InferUITool, UIMessage, UIMessagePart } from "ai";
import { BaseEditor, Descendant } from "slate";
import { HistoryEditor } from "slate-history";
import { ReactEditor, RenderElementProps } from "slate-react";
import { z } from "zod";
import { createTools } from "./toolTypes";
export { sourceSchema } from "@/features/tools/types";
export type { FileSource, Source } from "@/features/tools/types";
import type { Source } from "@/features/tools/types";
import type { createLoadSkillTool } from "@/features/skills/loadSkillTool";
import type { SkillInvocation } from "@/features/skills/skillUtils";
import type { CodeFinderUITool } from "../codeFinder/types";
import type { ReadConversationUITool } from "../conversationReader/types";
import type { ReadArtifactUITool, RunAnalysisUITool } from "../analysis/types";
import type { FanOutUITool } from "../fanout/types";

const fileReferenceSchema = z.object({
    type: z.literal('file'),
    id: z.string(),
    repo: z.string(),
    /** The branch, tag or commit cited (`@file:{repo@revision::path}`); unset for the default branch. */
    revision: z.string().optional(),
    path: z.string(),
    range: z.object({
        startLine: z.number(),
        endLine: z.number(),
    }).optional(),
});
export type FileReference = z.infer<typeof fileReferenceSchema>;

export const referenceSchema = z.discriminatedUnion('type', [
    fileReferenceSchema,
]);
export type Reference = z.infer<typeof referenceSchema>;

export const repoSearchScopeSchema = z.object({
    type: z.literal('repo'),
    value: z.string(),
    name: z.string(),
    codeHostType: z.string(),
});
export type RepoSearchScope = z.infer<typeof repoSearchScopeSchema>;

export const repoSetSearchScopeSchema = z.object({
    type: z.literal('reposet'),
    value: z.string(),
    name: z.string(),
    repoCount: z.number(),
});
export type RepoSetSearchScope = z.infer<typeof repoSetSearchScopeSchema>;

export const searchScopeSchema = z.discriminatedUnion('type', [
    repoSearchScopeSchema,
    repoSetSearchScopeSchema,
]);
export type SearchScope = z.infer<typeof searchScopeSchema>;

export const sbChatMessageMetadataSchema = z.object({
    modelName: z.string().optional(),
    totalInputTokens: z.number().optional(),
    totalOutputTokens: z.number().optional(),
    totalTokens: z.number().optional(),
    totalCacheReadTokens: z.number().optional(),
    totalCacheWriteTokens: z.number().optional(),
    totalResponseTimeMs: z.number().optional(),
    /** Estimated cost of the run, one amount per currency (models without a price are left out). */
    estimatedCost: z.array(z.object({ currency: z.string(), amount: z.number() })).optional(),
    /** Tokens used by batches of sub-tasks (fan_out), not included in the totals above. */
    subtaskTokens: z.number().optional(),
    /** Estimated cost of the batches of sub-tasks. */
    subtaskEstimatedCost: z.array(z.object({ currency: z.string(), amount: z.number() })).optional(),
    feedback: z.array(z.object({
        type: z.enum(['like', 'dislike']),
        timestamp: z.string(), // ISO date string
        userId: z.string().optional(),
    })).optional(),
    selectedSearchScopes: z.array(searchScopeSchema).optional(),
    traceId: z.string().optional(),
});

export type SBChatMessageMetadata = z.infer<typeof sbChatMessageMetadataSchema>;

export type SBChatMessageToolTypes = {
    [K in keyof ReturnType<typeof createTools>]: InferUITool<ReturnType<typeof createTools>[K]>;
} & {
    load_skill: InferUITool<ReturnType<typeof createLoadSkillTool>>;
    code_finder: CodeFinderUITool;
    read_conversation: ReadConversationUITool;
    run_analysis: RunAnalysisUITool;
    read_artifact: ReadArtifactUITool;
    fan_out: FanOutUITool;
};

export type SBChatMessageDataParts = {
    // The `source` data type allows us to know what sources the LLM saw
    // during retrieval.
    "source": Source,
    // Skills explicitly invoked by the user (via `/name`) for a user message.
    "skill": SkillInvocation,
}

export type SBChatMessage = UIMessage<
    SBChatMessageMetadata,
    SBChatMessageDataParts,
    SBChatMessageToolTypes
>;

export type SBChatMessagePart = UIMessagePart<
    SBChatMessageDataParts,
    SBChatMessageToolTypes
>;

// Slate specific types //

export type CustomText = { text: string; }

export type ParagraphElement = {
    type: 'paragraph'
    align?: string
    children: Descendant[];
}

export type FileMentionData = {
    type: 'file';
    repo: string;
    path: string;
    name: string;
    language: string;
    revision: string;
}

export type SkillMentionData = {
    type: 'skill';
    id: string;
    name: string;
    description: string;
}

export type MentionData = FileMentionData | SkillMentionData;

export type MentionElement = {
    type: 'mention';
    data: MentionData;
    children: CustomText[];
}

export type CustomElement =
    ParagraphElement |
    MentionElement
    ;


export type CustomEditor =
    BaseEditor &
    ReactEditor &
    HistoryEditor
    ;

export type RenderElementPropsFor<T> = RenderElementProps & {
    element: T
}

declare module 'slate' {
    interface CustomTypes {
        Editor: CustomEditor
        Element: CustomElement
        Text: CustomText
    }
}

/////////////////////////

// Misc //
export type SetChatStatePayload = {
    inputMessage: CreateUIMessage<SBChatMessage>;
    selectedSearchScopes: SearchScope[];
}


export { languageModelProviders, languageModelInfoSchema } from "@/features/llm/types";
export type { LanguageModelProvider, LanguageModelInfo } from "@/features/llm/types";

