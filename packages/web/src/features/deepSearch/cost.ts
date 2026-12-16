/**
 * Cost estimation of Deep Search runs from token usage and the prices
 * configured for each language model (`pricing`, per 1 million tokens).
 *
 * This module is shared between the client and the server.
 */

/** Token usage of one model. `cachedInputTokens` is part of `inputTokens`. */
export type ModelTokenUsage = {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
};

/** Token usage keyed by language model key. */
export type UsageByModel = Record<string, ModelTokenUsage>;

/** Prices of a model per 1 million tokens. */
export type ModelPricing = {
    currency?: string;
    input: number;
    cachedInput?: number;
    output: number;
};

export type CostAmount = { currency: string, amount: number };

export type CostEstimate = {
    /** One amount per currency (usually a single one). */
    amounts: CostAmount[];
    /** Tokens used by models without a price; not included in the amounts. */
    unpricedTokens: number;
};

export const DEFAULT_CURRENCY = 'USD';

const PER_TOKENS = 1_000_000;

export const emptyCost = (): CostEstimate => ({ amounts: [], unpricedTokens: 0 });

/** Adds `usage` into `target` (mutating it). */
export const addUsageByModel = (target: UsageByModel, usage: UsageByModel) => {
    for (const [key, value] of Object.entries(usage)) {
        const current = target[key] ?? { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
        target[key] = {
            inputTokens: current.inputTokens + value.inputTokens,
            cachedInputTokens: current.cachedInputTokens + value.cachedInputTokens,
            outputTokens: current.outputTokens + value.outputTokens,
        };
    }
    return target;
};

/** Cost of one model's usage at the given prices. */
export const estimateModelCost = (usage: ModelTokenUsage, pricing: ModelPricing): CostAmount => {
    const cached = Math.min(usage.cachedInputTokens, usage.inputTokens);
    const uncached = usage.inputTokens - cached;
    const amount = (
        uncached * pricing.input +
        cached * (pricing.cachedInput ?? pricing.input) +
        usage.outputTokens * pricing.output
    ) / PER_TOKENS;
    return { currency: (pricing.currency ?? DEFAULT_CURRENCY).toUpperCase(), amount };
};

/** Adds `amount` into `target` (mutating it). */
const addAmount = (target: CostAmount[], amount: CostAmount) => {
    const existing = target.find((item) => item.currency === amount.currency);
    if (existing) {
        existing.amount += amount.amount;
    } else {
        target.push({ ...amount });
    }
};

/** Adds `cost` into `target` (mutating it). */
export const addCost = (target: CostEstimate, cost: CostEstimate) => {
    for (const amount of cost.amounts) {
        addAmount(target.amounts, amount);
    }
    target.unpricedTokens += cost.unpricedTokens;
    return target;
};

/** Estimates the cost of token usage across models. */
export const estimateCost = (
    usageByModel: UsageByModel,
    pricingByModel: Record<string, ModelPricing | undefined>,
): CostEstimate => {
    const cost = emptyCost();
    for (const [key, usage] of Object.entries(usageByModel)) {
        const pricing = pricingByModel[key];
        if (pricing) {
            addAmount(cost.amounts, estimateModelCost(usage, pricing));
        } else {
            cost.unpricedTokens += usage.inputTokens + usage.outputTokens;
        }
    }
    return cost;
};

const isModelTokenUsage = (value: unknown): value is ModelTokenUsage =>
    typeof value === 'object' && value !== null &&
    typeof (value as ModelTokenUsage).inputTokens === 'number' &&
    typeof (value as ModelTokenUsage).outputTokens === 'number';

/**
 * The per-model usage of a stored question. Questions recorded before
 * `usageByModel` existed attribute all their tokens to the question's model.
 */
export const getQuestionUsageByModel = (question: {
    usageByModel?: unknown;
    modelKey: string | null;
    inputTokens: number;
    cachedInputTokens?: number;
    outputTokens: number;
}): UsageByModel => {
    if (question.usageByModel && typeof question.usageByModel === 'object') {
        const usage: UsageByModel = {};
        for (const [key, value] of Object.entries(question.usageByModel as Record<string, unknown>)) {
            if (isModelTokenUsage(value)) {
                usage[key] = {
                    inputTokens: value.inputTokens,
                    cachedInputTokens: typeof value.cachedInputTokens === 'number' ? value.cachedInputTokens : 0,
                    outputTokens: value.outputTokens,
                };
            }
        }
        if (Object.keys(usage).length > 0) {
            return usage;
        }
    }
    if (!question.modelKey || question.inputTokens + question.outputTokens === 0) {
        return {};
    }
    return {
        [question.modelKey]: {
            inputTokens: question.inputTokens,
            cachedInputTokens: question.cachedInputTokens ?? 0,
            outputTokens: question.outputTokens,
        },
    };
};

/** Formats an amount, keeping enough precision for small (sub-cent) costs. */
export const formatCostAmount = ({ currency, amount }: CostAmount, locale?: string) => {
    const maximumFractionDigits = amount === 0 ? 2 : amount < 0.01 ? 4 : amount < 1 ? 3 : 2;
    try {
        return new Intl.NumberFormat(locale, { style: 'currency', currency, maximumFractionDigits, minimumFractionDigits: Math.min(2, maximumFractionDigits) }).format(amount);
    } catch {
        // Unknown currency code.
        return `${amount.toFixed(maximumFractionDigits)} ${currency}`;
    }
};

/** Adds up lists of amounts, one amount per currency. */
export const sumCostAmounts = (...lists: (CostAmount[] | undefined)[]) => {
    const total: CostAmount[] = [];
    for (const amount of lists.flatMap((list) => list ?? [])) {
        addAmount(total, amount);
    }
    return total;
};

/** Formats all amounts of an estimate, e.g. "$0.12 + ¥0.80". Empty when nothing is priced. */
export const formatCost = (amounts: CostAmount[], locale?: string) =>
    amounts.map((amount) => formatCostAmount(amount, locale)).join(' + ');
