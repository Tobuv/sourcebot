import { describe, expect, test } from 'vitest';
import { estimateCost, estimateModelCost, formatCostAmount, getQuestionUsageByModel } from './cost';
import { Budget } from './runtime/budget';

describe('estimateModelCost', () => {
    test('prices cached input separately and defaults the currency to USD', () => {
        const cost = estimateModelCost(
            { inputTokens: 1_000_000, cachedInputTokens: 800_000, outputTokens: 100_000 },
            { input: 2, cachedInput: 0.2, output: 8 },
        );
        // 200k × 2 + 800k × 0.2 + 100k × 8 (per million) = 0.4 + 0.16 + 0.8
        expect(cost.currency).toBe('USD');
        expect(cost.amount).toBeCloseTo(1.36);
    });

    test('uses the input price for cached tokens when no cached price is set', () => {
        const cost = estimateModelCost({ inputTokens: 1_000_000, cachedInputTokens: 500_000, outputTokens: 0 }, { input: 1, output: 1, currency: 'cny' });
        expect(cost).toEqual({ currency: 'CNY', amount: 1 });
    });
});

describe('estimateCost', () => {
    test('sums models of the same currency and reports unpriced tokens', () => {
        const cost = estimateCost({
            a: { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 },
            b: { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 },
            c: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5 },
        }, { a: { input: 1, output: 1 }, b: { input: 2, output: 1 } });
        expect(cost.amounts).toEqual([{ currency: 'USD', amount: 3 }]);
        expect(cost.unpricedTokens).toBe(15);
    });
});

describe('getQuestionUsageByModel', () => {
    test('reads stored per-model usage', () => {
        expect(getQuestionUsageByModel({
            usageByModel: { a: { inputTokens: 5, cachedInputTokens: 2, outputTokens: 1 }, bogus: 'x' },
            modelKey: 'a', inputTokens: 5, outputTokens: 1,
        })).toEqual({ a: { inputTokens: 5, cachedInputTokens: 2, outputTokens: 1 } });
    });

    test('falls back to the question model for older questions', () => {
        expect(getQuestionUsageByModel({ usageByModel: null, modelKey: 'a', inputTokens: 5, cachedInputTokens: 1, outputTokens: 1 }))
            .toEqual({ a: { inputTokens: 5, cachedInputTokens: 1, outputTokens: 1 } });
        expect(getQuestionUsageByModel({ usageByModel: null, modelKey: null, inputTokens: 5, outputTokens: 1 })).toEqual({});
    });
});

describe('formatCostAmount', () => {
    test('keeps precision for small amounts', () => {
        expect(formatCostAmount({ currency: 'USD', amount: 0.00123 }, 'en-US')).toBe('$0.0012');
        expect(formatCostAmount({ currency: 'USD', amount: 12.345 }, 'en-US')).toBe('$12.35');
        expect(formatCostAmount({ currency: 'XYZ1', amount: 1 }, 'en-US')).toBe('1.00 XYZ1');
    });
});

describe('Budget usage by model', () => {
    const limits = { maxSteps: 100, maxTokens: 1_000_000, maxDurationMs: 60_000, answerThreshold: 0.85 };

    test('records cached tokens from the AI SDK usage and merges child budgets', () => {
        const parent = new Budget(limits);
        parent.recordUsage({ inputTokens: 100, outputTokens: 10, inputTokenDetails: { cacheReadTokens: 60 } }, 'main');
        const child = parent.child(0.25);
        child.recordUsage({ inputTokens: 50, outputTokens: 5, cachedInputTokens: 20 }, 'fast');
        parent.mergeUsage(child);

        expect(parent.usage).toMatchObject({ inputTokens: 150, cachedInputTokens: 80, outputTokens: 15, totalTokens: 165 });
        expect(parent.usageByModel).toEqual({
            main: { inputTokens: 100, cachedInputTokens: 60, outputTokens: 10 },
            fast: { inputTokens: 50, cachedInputTokens: 20, outputTokens: 5 },
        });
    });

    test('counts cached input at a discount towards the token limit', () => {
        const budget = new Budget({ ...limits, maxTokens: 100_000 });
        // 90k cached input counts 9k; 10k uncached input and 1k output count fully.
        budget.recordUsage({ inputTokens: 100_000, outputTokens: 1_000, inputTokenDetails: { cacheReadTokens: 90_000 } }, 'main');
        expect(budget.usage.totalTokens).toBe(101_000);
        expect(budget.budgetTokens).toBeCloseTo(20_000);
        expect(budget.tokensExceeded).toBe(false);
        expect(budget.mustAnswer).toBe(false);
        // Children get a share of what is left of the discounted budget.
        expect(budget.child(0.5).limits.maxTokens).toBe(40_000);

        budget.recordUsage({ inputTokens: 70_000, outputTokens: 0 }, 'main');
        expect(budget.mustAnswer).toBe(true);
    });
});
