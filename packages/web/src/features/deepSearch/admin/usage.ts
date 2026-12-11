import type { DeepSearchQuestionState } from "@sourcebot/db";
import { addCost, CostAmount, CostEstimate, emptyCost, estimateCost, getQuestionUsageByModel, ModelPricing, UsageByModel } from "../cost";

export const USAGE_PERIODS = [7, 30, 90] as const;
export type UsagePeriod = typeof USAGE_PERIODS[number];

/** The fields of a question needed to compute usage analytics. */
export type UsageQuestion = {
    state: DeepSearchQuestionState;
    source: string;
    modelKey: string | null;
    askedById: string | null;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    /** Token usage per model key (see `getQuestionUsageByModel`). */
    usageByModel: unknown;
    stepCount: number;
    createdAt: Date;
    startedAt: Date | null;
    finishedAt: Date | null;
};

/** Model usage that is not a question, e.g. a code_finder call from MCP. */
export type UsageEventRecord = {
    userId: string;
    source: string;
    modelKey: string | null;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    createdAt: Date;
};

export type UsageBreakdownItem = {
    key: string;
    questions: number;
    tokens: number;
    /** Estimated cost, one amount per currency. */
    cost: CostAmount[];
};

export type DeepSearchUsage = {
    totals: {
        questions: number;
        completed: number;
        failed: number;
        canceled: number;
        inProgress: number;
        inputTokens: number;
        /** Input tokens served from the providers' prompt caches. */
        cachedInputTokens: number;
        outputTokens: number;
        /** Estimated cost at the models' current prices. */
        cost: CostEstimate;
        activeUsers: number;
        /** Average duration of finished runs, in milliseconds. */
        averageDurationMs?: number;
        /** Average number of steps of finished runs. */
        averageSteps?: number;
    };
    /** One entry per day of the period, oldest first (dates are YYYY-MM-DD in the requested time zone). */
    daily: { date: string, questions: number, tokens: number }[];
    bySource: UsageBreakdownItem[];
    byModel: UsageBreakdownItem[];
    byUser: (UsageBreakdownItem & { userId: string })[];
};

const DAY_MS = 24 * 60 * 60 * 1000;

const getDateKey = (date: Date, timeZone: string) => {
    // en-CA formats dates as YYYY-MM-DD.
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
};

/** Resolves a time zone, falling back to UTC when it is not a valid IANA name. */
export const resolveTimeZone = (timeZone: string | undefined) => {
    if (!timeZone) {
        return 'UTC';
    }
    try {
        new Intl.DateTimeFormat('en-CA', { timeZone });
        return timeZone;
    } catch {
        return 'UTC';
    }
};

const addTo = (map: Map<string, UsageBreakdownItem>, key: string, { questions, tokens, cost }: { questions: number, tokens: number, cost: CostEstimate }) => {
    const item = map.get(key) ?? { key, questions: 0, tokens: 0, cost: [] };
    item.questions += questions;
    item.tokens += tokens;
    item.cost = addCost({ amounts: item.cost, unpricedTokens: 0 }, cost).amounts;
    map.set(key, item);
};

const sumTokens = (usage: UsageByModel) =>
    Object.values(usage).reduce((sum, item) => sum + item.inputTokens + item.outputTokens, 0);

const sortItems = <T extends UsageBreakdownItem>(items: Iterable<T>) =>
    [...items].sort((a, b) => b.questions - a.questions || b.tokens - a.tokens || a.key.localeCompare(b.key));

/**
 * Aggregates Deep Search usage over the last `days` days (including today)
 * from the questions asked in that period and other model usage (`events`,
 * which add tokens and cost but are not questions). Costs are estimated with
 * `pricing` (by model key); models without a price are counted as unpriced.
 */
export const aggregateUsage = (
    questions: UsageQuestion[],
    { days, now, timeZone, events = [], pricing = {} }: {
        days: number;
        now: Date;
        timeZone: string;
        events?: UsageEventRecord[];
        pricing?: Record<string, ModelPricing | undefined>;
    },
): DeepSearchUsage => {
    const daily = new Map<string, { date: string, questions: number, tokens: number }>();
    for (let offset = days - 1; offset >= 0; offset--) {
        const date = getDateKey(new Date(now.getTime() - offset * DAY_MS), timeZone);
        daily.set(date, { date, questions: 0, tokens: 0 });
    }

    const bySource = new Map<string, UsageBreakdownItem>();
    const byModel = new Map<string, UsageBreakdownItem>();
    const byUser = new Map<string, UsageBreakdownItem>();
    const totals: DeepSearchUsage['totals'] = {
        questions: 0, completed: 0, failed: 0, canceled: 0, inProgress: 0,
        inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, cost: emptyCost(), activeUsers: 0,
    };
    let finishedRuns = 0;
    let totalDurationMs = 0;
    let totalSteps = 0;

    for (const question of questions) {
        const day = daily.get(getDateKey(question.createdAt, timeZone));
        if (!day) {
            continue;
        }
        const usageByModel = getQuestionUsageByModel(question);
        const tokens = question.inputTokens + question.outputTokens;
        const cost = estimateCost(usageByModel, pricing);
        day.questions += 1;
        day.tokens += tokens;

        totals.questions += 1;
        totals.inputTokens += question.inputTokens;
        totals.cachedInputTokens += question.cachedInputTokens;
        totals.outputTokens += question.outputTokens;
        addCost(totals.cost, cost);
        switch (question.state) {
            case 'COMPLETED': totals.completed += 1; break;
            case 'ERROR': totals.failed += 1; break;
            case 'CANCELED': totals.canceled += 1; break;
            default: totals.inProgress += 1;
        }
        if (question.startedAt && question.finishedAt) {
            finishedRuns += 1;
            totalDurationMs += question.finishedAt.getTime() - question.startedAt.getTime();
            totalSteps += question.stepCount;
        }

        addTo(bySource, question.source, { questions: 1, tokens, cost });
        // Tokens and cost go to the model that used them (sub-agents may use
        // another model); the question counts for the conversation's model.
        if (question.modelKey) {
            addTo(byModel, question.modelKey, { questions: 1, tokens: 0, cost: emptyCost() });
        }
        for (const [modelKey, usage] of Object.entries(usageByModel)) {
            addTo(byModel, modelKey, {
                questions: 0,
                tokens: usage.inputTokens + usage.outputTokens,
                cost: estimateCost({ [modelKey]: usage }, pricing),
            });
        }
        if (question.askedById) {
            addTo(byUser, question.askedById, { questions: 1, tokens, cost });
        }
    }

    for (const event of events) {
        const day = daily.get(getDateKey(event.createdAt, timeZone));
        if (!day) {
            continue;
        }
        const usageByModel = getQuestionUsageByModel(event);
        const tokens = event.inputTokens + event.outputTokens;
        const cost = estimateCost(usageByModel, pricing);
        if (sumTokens(usageByModel) === 0 && tokens > 0) {
            // No model recorded: the tokens cannot be priced.
            cost.unpricedTokens += tokens;
        }
        day.tokens += tokens;
        totals.inputTokens += event.inputTokens;
        totals.cachedInputTokens += event.cachedInputTokens;
        totals.outputTokens += event.outputTokens;
        addCost(totals.cost, cost);
        addTo(bySource, event.source, { questions: 0, tokens, cost });
        if (event.modelKey) {
            addTo(byModel, event.modelKey, { questions: 0, tokens, cost });
        }
        addTo(byUser, event.userId, { questions: 0, tokens, cost });
    }

    totals.activeUsers = byUser.size;
    if (finishedRuns > 0) {
        totals.averageDurationMs = Math.round(totalDurationMs / finishedRuns);
        totals.averageSteps = Math.round((totalSteps / finishedRuns) * 10) / 10;
    }

    return {
        totals,
        daily: [...daily.values()],
        bySource: sortItems(bySource.values()),
        byModel: sortItems(byModel.values()),
        byUser: sortItems(byUser.values()).map((item) => ({ ...item, userId: item.key })),
    };
};
