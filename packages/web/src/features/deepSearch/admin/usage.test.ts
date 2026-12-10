import { describe, expect, test } from 'vitest';
import { aggregateUsage, resolveTimeZone, UsageQuestion } from './usage';

const NOW = new Date('2026-12-10T12:00:00Z');

const question = (overrides: Partial<UsageQuestion>): UsageQuestion => ({
    state: 'COMPLETED',
    source: 'web',
    modelKey: 'model-a',
    askedById: 'u1',
    inputTokens: 100,
    outputTokens: 10,
    stepCount: 5,
    createdAt: new Date('2026-12-10T08:00:00Z'),
    startedAt: new Date('2026-12-10T08:00:00Z'),
    finishedAt: new Date('2026-12-10T08:01:00Z'),
    ...overrides,
});

describe('aggregateUsage', () => {
    test('returns one zero-filled entry per day, oldest first', () => {
        const usage = aggregateUsage([], { days: 7, now: NOW, timeZone: 'UTC' });
        expect(usage.daily.map((day) => day.date)).toEqual([
            '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10',
        ]);
        expect(usage.totals).toMatchObject({ questions: 0, activeUsers: 0 });
        expect(usage.totals.averageDurationMs).toBeUndefined();
    });

    test('counts states, tokens, users, durations and breakdowns', () => {
        const usage = aggregateUsage([
            question({}),
            question({ state: 'ERROR', source: 'api', askedById: 'u2', inputTokens: 50, outputTokens: 0, stepCount: 1, finishedAt: new Date('2026-12-10T08:03:00Z') }),
            question({ state: 'CANCELED', modelKey: 'model-b', createdAt: new Date('2026-12-09T08:00:00Z') }),
            question({ state: 'PROCESSING', finishedAt: null }),
        ], { days: 7, now: NOW, timeZone: 'UTC' });

        expect(usage.totals).toEqual({
            questions: 4, completed: 1, failed: 1, canceled: 1, inProgress: 1,
            inputTokens: 350, outputTokens: 30, activeUsers: 2,
            averageDurationMs: (60_000 + 180_000 + 60_000) / 3,
            averageSteps: Math.round(((5 + 1 + 5) / 3) * 10) / 10,
        });
        expect(usage.daily.slice(-2)).toEqual([
            { date: '2026-12-09', questions: 1, tokens: 110 },
            { date: '2026-12-10', questions: 3, tokens: 270 },
        ]);
        expect(usage.bySource).toEqual([{ key: 'web', questions: 3, tokens: 330 }, { key: 'api', questions: 1, tokens: 50 }]);
        expect(usage.byModel.map((item) => item.key)).toEqual(['model-a', 'model-b']);
        expect(usage.byUser).toEqual([
            { key: 'u1', userId: 'u1', questions: 3, tokens: 330 },
            { key: 'u2', userId: 'u2', questions: 1, tokens: 50 },
        ]);
    });

    test('buckets days in the requested time zone and drops questions outside the period', () => {
        const usage = aggregateUsage([
            // 2026-12-09 20:00 UTC is already 2026-12-10 in Shanghai.
            question({ createdAt: new Date('2026-12-09T20:00:00Z') }),
            question({ createdAt: new Date('2026-11-01T00:00:00Z') }),
        ], { days: 7, now: NOW, timeZone: 'Asia/Shanghai' });
        expect(usage.totals.questions).toBe(1);
        expect(usage.daily[usage.daily.length - 1]).toEqual({ date: '2026-12-10', questions: 1, tokens: 110 });
    });
});

describe('resolveTimeZone', () => {
    test('falls back to UTC for missing or invalid time zones', () => {
        expect(resolveTimeZone(undefined)).toBe('UTC');
        expect(resolveTimeZone('Not/AZone')).toBe('UTC');
        expect(resolveTimeZone('Asia/Shanghai')).toBe('Asia/Shanghai');
    });
});
