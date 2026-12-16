import type { DeepSearchQuestionMode } from "@sourcebot/db";
import { env } from "@sourcebot/shared";

/** Most code_finder calls per question in deep mode (standard: `CODE_FINDER_MAX_CALLS`). */
export const DEEP_CODE_FINDER_MAX_CALLS = 30;
/** Most analyses per question in deep mode (standard: `MAX_ANALYSES_PER_RUN`). */
export const DEEP_MAX_ANALYSES = 60;
/**
 * Deep mode keeps this many times more context before compacting tool
 * results: thorough research works with more files at once, and re-reading
 * compacted files costs more than the larger (mostly cached) context.
 */
export const DEEP_CONTEXT_MULTIPLIER = 2;

export type RunLimits = {
    maxSteps: number;
    maxTokens: number;
    /** Research time, pauses excluded. */
    maxDurationMs: number;
    /** Most code_finder calls per question. */
    codeFinderCalls: number;
    /** Most run_analysis calls per question. */
    analyses: number;
    /** Context size (estimated tokens) above which older tool results are compacted. */
    contextCompactionTokens: number;
};

/** The limits of the main agent of a question asked in the given mode. */
export const getRunLimits = (
    mode: DeepSearchQuestionMode,
    standardCalls: { codeFinderCalls: number, analyses: number },
): RunLimits => mode === 'DEEP'
    ? {
        maxSteps: env.DEEPSEARCH_DEEP_MAX_STEP_COUNT,
        maxTokens: env.DEEPSEARCH_DEEP_MAX_TOKENS,
        maxDurationMs: env.DEEPSEARCH_DEEP_MAX_DURATION_MS,
        codeFinderCalls: DEEP_CODE_FINDER_MAX_CALLS,
        analyses: DEEP_MAX_ANALYSES,
        contextCompactionTokens: env.DEEPSEARCH_CONTEXT_COMPACTION_TOKENS * DEEP_CONTEXT_MULTIPLIER,
    }
    : {
        maxSteps: env.DEEPSEARCH_MAX_STEP_COUNT,
        maxTokens: env.DEEPSEARCH_MAX_TOKENS,
        maxDurationMs: env.DEEPSEARCH_MAX_DURATION_MS,
        ...standardCalls,
        contextCompactionTokens: env.DEEPSEARCH_CONTEXT_COMPACTION_TOKENS,
    };
