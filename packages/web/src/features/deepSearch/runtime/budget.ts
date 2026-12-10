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

export class Budget {
    private steps = 0;
    private inputTokens = 0;
    private outputTokens = 0;
    private readonly startedAt: number;

    constructor(public readonly limits: BudgetLimits, private readonly now: () => number = Date.now) {
        this.startedAt = now();
    }

    recordStep() {
        this.steps += 1;
    }

    recordUsage(usage: { inputTokens?: number, outputTokens?: number }) {
        this.inputTokens += usage.inputTokens ?? 0;
        this.outputTokens += usage.outputTokens ?? 0;
    }

    get usage() {
        return {
            steps: this.steps,
            inputTokens: this.inputTokens,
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
