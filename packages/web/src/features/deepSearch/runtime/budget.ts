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

export class Budget {
    private steps = 0;
    private inputTokens = 0;
    private cachedInputTokens = 0;
    private outputTokens = 0;
    private readonly byModel: UsageByModel = {};
    private readonly startedAt: number;

    constructor(public readonly limits: BudgetLimits, private readonly now: () => number = Date.now) {
        this.startedAt = now();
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
            durationMs: this.now() - this.startedAt,
        };
    }

    /** The highest fraction consumed across all limits. */
    get consumedFraction() {
        const { steps, totalTokens, durationMs } = this.usage;
        return Math.max(
            steps / this.limits.maxSteps,
            totalTokens / this.limits.maxTokens,
            durationMs / this.limits.maxDurationMs,
        );
    }

    /** Whether the agent must stop researching and answer. */
    get mustAnswer() {
        return this.consumedFraction >= this.limits.answerThreshold;
    }

    get tokensExceeded() {
        return this.usage.totalTokens >= this.limits.maxTokens;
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
        const { steps, totalTokens } = this.usage;
        return new Budget({
            maxSteps: overrides.maxSteps ?? Math.max(1, Math.floor((this.limits.maxSteps - steps) * share)),
            maxTokens: overrides.maxTokens ?? Math.max(1, Math.floor((this.limits.maxTokens - totalTokens) * share)),
            maxDurationMs: overrides.maxDurationMs ?? Math.max(1, Math.floor(this.remainingDurationMs * share)),
            answerThreshold: overrides.answerThreshold ?? this.limits.answerThreshold,
        }, this.now);
    }
}
