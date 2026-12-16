import { addUsageByModel, UsageByModel } from "../cost";

/**
 * Tracks the resources consumed by a Deep Search run (steps, tokens and wall
 * time). Once any of them crosses the soft threshold, the agent is forced to
 * answer; once a hard limit is reached, the run stops.
 */
export type BudgetLimits = {
    maxSteps: number;
    maxTokens: number;
    maxDurationMs: number;
    /** Fraction (0-1) of any limit after which the agent must answer. */
    answerThreshold: number;
};

/**
 * How much an input token served from the provider's prompt cache counts
 * towards the token limit, relative to other tokens. Cached input is billed at
 * about a tenth of the regular price by most providers.
 */
export const CACHED_INPUT_BUDGET_WEIGHT = 0.1;

/** The usage reported by the AI SDK for a step (or a plain token count). */
export type StepUsage = {
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
    inputTokenDetails?: { cacheReadTokens?: number };
};

/** Input tokens a provider served from its prompt cache. */
export const getCachedInputTokens = (usage: StepUsage) =>
    usage.inputTokenDetails?.cacheReadTokens ?? usage.cachedInputTokens ?? 0;

/** What a run consumed before it was paused or interrupted. */
export type BudgetUsageSnapshot = {
    steps: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    usageByModel?: UsageByModel;
    /** Time spent researching (pauses excluded). */
    durationMs: number;
};

export class Budget {
    private steps = 0;
    private inputTokens = 0;
    private cachedInputTokens = 0;
    private outputTokens = 0;
    private readonly byModel: UsageByModel = {};
    private readonly startedAt: number;
    /** Time spent in earlier segments of the run (before a pause or a restart). */
    private priorDurationMs = 0;

    constructor(public readonly limits: BudgetLimits, private readonly now: () => number = Date.now) {
        this.startedAt = now();
    }

    /** Creates a budget that continues from what an earlier segment of the run consumed. */
    static restore(limits: BudgetLimits, usage: BudgetUsageSnapshot, now: () => number = Date.now) {
        const budget = new Budget(limits, now);
        budget.steps = usage.steps;
        budget.inputTokens = usage.inputTokens;
        budget.cachedInputTokens = Math.min(usage.cachedInputTokens, usage.inputTokens);
        budget.outputTokens = usage.outputTokens;
        addUsageByModel(budget.byModel, usage.usageByModel ?? {});
        budget.priorDurationMs = Math.max(0, usage.durationMs);
        return budget;
    }

    recordStep() {
        this.steps += 1;
    }

    /**
     * Records the token usage of a model call. `modelKey` attributes it to a
     * model for cost estimation.
     */
    recordUsage(usage: StepUsage, modelKey?: string) {
        const input = usage.inputTokens ?? 0;
        const cached = Math.min(input, getCachedInputTokens(usage));
        const output = usage.outputTokens ?? 0;
        this.inputTokens += input;
        this.cachedInputTokens += cached;
        this.outputTokens += output;
        if (modelKey) {
            addUsageByModel(this.byModel, { [modelKey]: { inputTokens: input, cachedInputTokens: cached, outputTokens: output } });
        }
    }

    /** Adds the token usage of a child budget (e.g. a sub-agent) to this one. */
    mergeUsage(child: Budget) {
        this.inputTokens += child.inputTokens;
        this.cachedInputTokens += child.cachedInputTokens;
        this.outputTokens += child.outputTokens;
        addUsageByModel(this.byModel, child.byModel);
    }

    /** Token usage per model key. */
    get usageByModel(): UsageByModel {
        return structuredClone(this.byModel);
    }

    get usage() {
        return {
            steps: this.steps,
            inputTokens: this.inputTokens,
            cachedInputTokens: this.cachedInputTokens,
            outputTokens: this.outputTokens,
            totalTokens: this.inputTokens + this.outputTokens,
            /** Tokens counted towards `maxTokens`: cached input is discounted. */
            budgetTokens: this.budgetTokens,
            durationMs: this.priorDurationMs + this.now() - this.startedAt,
        };
    }

    /** Tokens counted towards `maxTokens`: cached input counts `CACHED_INPUT_BUDGET_WEIGHT`. */
    get budgetTokens() {
        return this.inputTokens - this.cachedInputTokens
            + this.cachedInputTokens * CACHED_INPUT_BUDGET_WEIGHT
            + this.outputTokens;
    }

    /** The highest fraction consumed across all limits. */
    get consumedFraction() {
        const { steps, durationMs } = this.usage;
        return Math.max(
            steps / this.limits.maxSteps,
            this.budgetTokens / this.limits.maxTokens,
            durationMs / this.limits.maxDurationMs,
        );
    }

    /** Whether the agent must stop researching and answer. */
    get mustAnswer() {
        return this.consumedFraction >= this.limits.answerThreshold;
    }

    get tokensExceeded() {
        return this.budgetTokens >= this.limits.maxTokens;
    }

    get exhausted() {
        return this.consumedFraction >= 1;
    }

    get remainingDurationMs() {
        return Math.max(0, this.limits.maxDurationMs - this.usage.durationMs);
    }

    /**
     * Creates a child budget (e.g. for a sub-agent) limited to a share of what is left.
     */
    child(share: number, overrides: Partial<BudgetLimits> = {}) {
        const { steps } = this.usage;
        return new Budget({
            maxSteps: overrides.maxSteps ?? Math.max(1, Math.floor((this.limits.maxSteps - steps) * share)),
            maxTokens: overrides.maxTokens ?? Math.max(1, Math.floor((this.limits.maxTokens - this.budgetTokens) * share)),
            maxDurationMs: overrides.maxDurationMs ?? Math.max(1, Math.floor(this.remainingDurationMs * share)),
            answerThreshold: overrides.answerThreshold ?? this.limits.answerThreshold,
        }, this.now);
    }
}
