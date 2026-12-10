import type { DeepSearchQuestionState } from "@sourcebot/db";

export const USAGE_PERIODS = [7, 30, 90] as const;
export type UsagePeriod = typeof USAGE_PERIODS[number];

/** The fields of a question needed to compute usage analytics. */
export type UsageQuestion = {
    state: DeepSearchQuestionState;
    source: string;
    modelKey: string | null;
    askedById: string | null;
    inputTokens: number;
    outputTokens: number;
    stepCount: number;
    createdAt: Date;
    startedAt: Date | null;
    finishedAt: Date | null;
};

export type UsageBreakdownItem = { key: string, questions: number, tokens: number };

export type DeepSearchUsage = {
    totals: {
        questions: number;
        completed: number;
        failed: number;
        canceled: number;
        inProgress: number;
        inputTokens: number;
        outputTokens: number;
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

const addTo = (map: Map<string, UsageBreakdownItem>, key: string, tokens: number) => {
    const item = map.get(key) ?? { key, questions: 0, tokens: 0 };
    item.questions += 1;
    item.tokens += tokens;
    map.set(key, item);
};

const sortItems = <T extends UsageBreakdownItem>(items: Iterable<T>) =>
    [...items].sort((a, b) => b.questions - a.questions || b.tokens - a.tokens || a.key.localeCompare(b.key));

/**
 * Aggregates Deep Search usage over the last `days` days (including today)
 * from the questions asked in that period.
 */
export const aggregateUsage = (questions: UsageQuestion[], { days, now, timeZone }: { days: number, now: Date, timeZone: string }): DeepSearchUsage => {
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
        inputTokens: 0, outputTokens: 0, activeUsers: 0,
    };
    let finishedRuns = 0;
    let totalDurationMs = 0;
    let totalSteps = 0;

    for (const question of questions) {
        const tokens = question.inputTokens + question.outputTokens;
        const day = daily.get(getDateKey(question.createdAt, timeZone));
        if (!day) {
            continue;
        }
        day.questions += 1;
        day.tokens += tokens;

        totals.questions += 1;
        totals.inputTokens += question.inputTokens;
        totals.outputTokens += question.outputTokens;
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

        addTo(bySource, question.source, tokens);
        if (question.modelKey) {
            addTo(byModel, question.modelKey, tokens);
        }
        if (question.askedById) {
            addTo(byUser, question.askedById, tokens);
        }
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
