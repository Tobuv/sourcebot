import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { JSONValue } from "ai";
import type { ToolResult } from "@/features/tools/types";
import type { ModelPricing } from "../cost";
import { Budget } from "./budget";
import { SourceLedger } from "./ledger";
import { ContextTracker } from "./contextTracker";

export type RunModel = {
    model: LanguageModelV3;
    /** The key of the model config (see getLanguageModelKey). */
    key: string;
    displayName: string;
    /** The price of the model, if configured. */
    pricing?: ModelPricing;
    providerOptions?: Record<string, Record<string, JSONValue>>;
    temperature?: number;
};

/**
 * Everything a Deep Search run (or one of its sub-runs) needs. Sub-agents and
 * the analysis sandbox receive a child context: same identity and scope, a
 * slice of the remaining budget, and their own ledger which is merged back.
 */
export type RunContext = {
    questionId: string;
    /** The conversation the question belongs to (unset in sub-agent tests). */
    conversationId?: string;
    userId: string;
    orgId: number;
    /** Repositories the run may access. Empty means every repository the user can see. */
    scopeRepos: string[];
    models: {
        main: RunModel;
        fast: RunModel;
    };
    abortSignal: AbortSignal;
    budget: Budget;
    ledger: SourceLedger;
    /** Results of idempotent tool calls made during the run, keyed by name + input. */
    toolCache: Map<string, ToolResult<unknown>>;
    /** Number of sub-agent calls made during the run. */
    subagentCalls: { count: number };
    /** Number of analyses run during the question (restored when a paused run resumes). */
    analysisCalls?: { count: number };
    /** Per-question limits of sub-agent calls and analyses; larger in deep mode. */
    callLimits?: { codeFinder: number, analyses: number };
    /** Which tool results are still in the agent's context (one per agent). */
    contextTracker: ContextTracker;
    /**
     * The branch, tag or commit the tools search and read when a call doesn't
     * name one: set for sub-agents working on a revision (code_finder, fan_out items).
     */
    defaultRef?: string;
};

export const createChildContext = (parent: RunContext, budgetShare: number, overrides: Parameters<Budget['child']>[1] = {}): RunContext => ({
    ...parent,
    budget: parent.budget.child(budgetShare, overrides),
    ledger: new SourceLedger(),
    // A sub-agent has its own message history.
    contextTracker: new ContextTracker(),
});
