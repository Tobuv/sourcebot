import { z } from "zod";
import type { ToolResult } from "@/features/tools/types";
import type { ArtifactInfo } from "../artifacts/types";
import type { CostAmount } from "../cost";

export const FAN_OUT_TOOL_NAME = 'fan_out';

/** Items that can be listed in the call; longer lists come from a file. */
export const MAX_INLINE_ITEMS = 100;
/** Most steps the sub-agent of one item can take. */
export const MAX_STEPS_PER_ITEM = 30;
export const DEFAULT_STEPS_PER_ITEM = 15;
/** Items run first (and reviewed by the user) when a batch needs approval. */
export const PILOT_ITEMS = 5;
/** Most characters of an item's details. */
export const MAX_ITEM_DETAILS_CHARS = 4_000;

export const fanOutOutputFieldSchema = z.object({
    name: z.string()
        .regex(/^[A-Za-z][A-Za-z0-9_]{0,39}$/, 'Use letters, digits and underscores (at most 40 characters), starting with a letter.')
        .describe('The field name, used as a column of the results, e.g. "formula".'),
    description: z.string().min(1).max(500).describe('What the sub-agent puts in this field.'),
    type: z.enum(['string', 'number', 'boolean']).optional().describe('The type of the value (default "string").'),
    values: z.array(z.string().min(1).max(100)).min(2).max(20).optional()
        .describe('The allowed values, for a field with a fixed set of answers (e.g. ["same", "different", "unclear"]).'),
});
export type FanOutOutputField = z.infer<typeof fanOutOutputFieldSchema>;

export const fanOutItemSchema = z.object({
    key: z.string().min(1).max(200).optional().describe('A unique id of the item, used in the results. Defaults to its position (1, 2, ...).'),
    repo: z.string().min(1).optional().describe('The repository of the item, exactly as returned by list_repos. Required when `tools` is "repository".'),
    ref: z.string().min(1).max(256).optional().describe('The branch, tag or commit of the item\'s repository the sub-agent works on, overriding the batch\'s `ref` (e.g. to compare branches: one item per branch).'),
}).passthrough().describe('One item. Its other fields (e.g. "metric", "path") are given to the sub-agent as the details of the item.');

export const FANOUT_TOOL_MODES = ['repository', 'none'] as const;
export type FanoutToolMode = typeof FANOUT_TOOL_MODES[number];

export const fanOutInputSchema = z.object({
    description: z.string().min(1).max(200).describe('One short sentence describing the batch, shown to the user, e.g. "Check how each reporting repository computes GMV".'),
    task: z.string().min(1).max(8_000).describe('Instructions for the sub-agent that handles ONE item: what to look for, how to judge it and what to report. The sub-agents do not see this conversation, so include everything they need (definitions, what counts as a match, edge cases). The item is given to them separately.'),
    items: z.array(fanOutItemSchema).min(1).max(MAX_INLINE_ITEMS).optional()
        .describe(`The items, for up to ${MAX_INLINE_ITEMS} items. Give either \`items\` or \`itemsFile\`.`),
    itemsFile: z.string().min(1).optional()
        .describe('The id or name of a CSV, TSV or JSON file exported earlier in this conversation (e.g. by run_analysis with sb.writeFile) that lists the items: one per row (with a header row) or per element of a JSON array. Columns/fields as for `items`.'),
    outputFields: z.array(fanOutOutputFieldSchema).min(1).max(20)
        .describe('The fields each sub-agent reports for its item; they become the columns of the results.'),
    ref: z.string().min(1).max(256).optional()
        .describe('The branch, tag or commit the sub-agents search and read (default: each repository\'s default branch). Check the name with list_branches first. An item can override it with its own `ref`.'),
    tools: z.enum(FANOUT_TOOL_MODES).optional()
        .describe('"repository" (default): each sub-agent can search and read the code of its item\'s repository (read-only). "none": the sub-agent only sees the item\'s details, e.g. to classify code snippets you collected.'),
    maxStepsPerItem: z.number().int().min(1).max(MAX_STEPS_PER_ITEM).optional()
        .describe(`Most tool-using steps per item (default ${DEFAULT_STEPS_PER_ITEM}).`),
});
export type FanOutInput = z.infer<typeof fanOutInputSchema>;

export const FANOUT_OUTCOMES = ['answered', 'not_found', 'unclear'] as const;
export type FanoutOutcome = typeof FANOUT_OUTCOMES[number];

export type FanoutFieldValue = string | number | boolean | null;

export type FanoutEvidence = {
    path: string;
    startLine?: number;
    endLine?: number;
    note?: string;
    /** Whether the sub-agent actually read (or saw in search results) this file. */
    verified: boolean;
};

/** What the sub-agent reported for an item. */
export type FanoutItemReport = {
    outcome: FanoutOutcome;
    fields: Record<string, FanoutFieldValue>;
    evidence: FanoutEvidence[];
    notes?: string;
};

export const FANOUT_ITEM_STATES = ['PENDING', 'RUNNING', 'DONE', 'FAILED', 'SKIPPED'] as const;
export type FanoutItemState = typeof FANOUT_ITEM_STATES[number];
export const FANOUT_BATCH_STATES = ['PILOT', 'AWAITING_APPROVAL', 'RUNNING', 'COMPLETED', 'DECLINED', 'CANCELED'] as const;
export type FanoutBatchState = typeof FANOUT_BATCH_STATES[number];
/** Batches whose items still run or that wait for a decision. */
export const ACTIVE_FANOUT_BATCH_STATES = ['PILOT', 'AWAITING_APPROVAL', 'RUNNING'] as const satisfies readonly FanoutBatchState[];

export type FanoutItemView = {
    index: number;
    key: string;
    repo?: string;
    state: FanoutItemState;
    report?: FanoutItemReport;
    error?: string;
};

/** What running the rest of a batch is expected to take, from its pilot. */
export type FanoutEstimate = {
    /** Items left to run. */
    remainingItems: number;
    /** Average tokens (input + output) per pilot item. */
    tokensPerItem: number;
    /** Estimated tokens of the remaining items. */
    tokens: number;
    /** Estimated cost of the remaining items, one amount per currency (empty when the model has no price). */
    cost: CostAmount[];
    /** Estimated time to run the remaining items. */
    durationMs: number;
    /** How much the remaining items count towards the user's quota. */
    quota: number;
};

export const FANOUT_DECISIONS = ['continue', 'adjust', 'skip'] as const;
export type FanoutDecisionAction = typeof FANOUT_DECISIONS[number];

export type FanoutDecision = {
    /** `expired`: nobody decided in time; treated like `skip`. */
    action: FanoutDecisionAction | 'expired';
    comment?: string;
    userId?: string;
    /** ISO date. */
    at: string;
};

/** The progress of a batch, shown while it runs or waits for approval. */
export type FanoutBatchSummary = {
    id: string;
    toolCallId: string;
    description: string;
    task: string;
    outputFields: Pick<FanOutOutputField, 'name' | 'description'>[];
    tools: FanoutToolMode;
    state: FanoutBatchState;
    totalItems: number;
    finishedItems: number;
    failedItems: number;
    pilotItems: number;
    inputTokens: number;
    outputTokens: number;
    /** ISO date. */
    startedAt?: string;
    /** While awaiting approval: the pilot's results and the estimate for the rest of the batch. */
    pilot?: {
        /** Empty when the batch waits for approval before any item runs. */
        items: FanoutItemView[];
        estimate?: FanoutEstimate;
        /** Items run by the question's earlier batches (when no pilot ran). */
        previousItems?: number;
    };
};

/** The result of a fan_out call. */
export type FanOutMetadata = {
    batchId: string;
    description: string;
    state: FanoutBatchState;
    totalItems: number;
    doneItems: number;
    failedItems: number;
    skippedItems: number;
    outcomes: Record<FanoutOutcome, number>;
    /** Evidence locations in files the sub-agents did not read. */
    unverifiedEvidence: number;
    decision?: FanoutDecision;
    /** The results files (CSV and JSON). */
    artifacts: ArtifactInfo[];
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    durationMs?: number;
};

export type FanOutUITool = {
    input: FanOutInput;
    output: ToolResult<FanOutMetadata>;
};
