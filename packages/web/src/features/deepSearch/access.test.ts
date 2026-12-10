import { describe, expect, test, vi } from 'vitest';
import { computeEntitlementUsage, getUsageWindowStart, WINDOW_MS } from './access';

vi.mock('server-only', () => ({ default: vi.fn() }));
vi.mock('@/prisma', () => ({ __unsafePrisma: {} }));
vi.mock('@sourcebot/shared', () => ({ env: {} }));

const NOW = new Date('2026-12-10T12:00:00Z');
const HOUR = WINDOW_MS.HOUR;
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const daily = { id: 'e1', name: 'Standard', limit: 3, window: 'DAY' as const };

describe('getUsageWindowStart', () => {
    test('starts one window before now when usage was never reset', () => {
        expect(getUsageWindowStart('DAY', null, NOW)).toEqual(ago(WINDOW_MS.DAY));
        expect(getUsageWindowStart('WEEK', undefined, NOW)).toEqual(ago(WINDOW_MS.WEEK));
    });

    test('starts at the reset time when it falls inside the window', () => {
        const resetAt = ago(2 * HOUR);
        expect(getUsageWindowStart('DAY', resetAt, NOW)).toEqual(resetAt);
    });

    test('ignores a reset older than the window', () => {
        expect(getUsageWindowStart('HOUR', ago(3 * HOUR), NOW)).toEqual(ago(HOUR));
    });
});

describe('computeEntitlementUsage', () => {
    test('counts only questions inside the window', () => {
        const usage = computeEntitlementUsage(daily, null, [ago(HOUR), ago(25 * HOUR), ago(23 * HOUR)], NOW);
        expect(usage).toMatchObject({ entitlementId: 'e1', name: 'Standard', limit: 3, window: 'DAY', used: 2 });
    });

    test('frees up capacity when the oldest counted question leaves the window', () => {
        const usage = computeEntitlementUsage(daily, null, [ago(HOUR), ago(20 * HOUR), ago(5 * HOUR)], NOW);
        expect(usage.resetsAt).toEqual(new Date(ago(20 * HOUR).getTime() + WINDOW_MS.DAY));
    });

    test('does not count questions before a reset', () => {
        const usage = computeEntitlementUsage(daily, ago(2 * HOUR), [ago(HOUR), ago(3 * HOUR), ago(10 * HOUR)], NOW);
        expect(usage.used).toBe(1);
        expect(usage.resetsAt).toEqual(new Date(ago(HOUR).getTime() + WINDOW_MS.DAY));
    });

    test('ignores questions dated after now', () => {
        const usage = computeEntitlementUsage(daily, null, [new Date(NOW.getTime() + 1000)], NOW);
        expect(usage.used).toBe(0);
        expect(usage.resetsAt).toBeUndefined();
    });

    test('reports no reset time when nothing is used', () => {
        const usage = computeEntitlementUsage(daily, null, [], NOW);
        expect(usage).toMatchObject({ used: 0, resetsAt: undefined });
    });

    test('adds weighted events (e.g. code_finder) to the questions', () => {
        const usage = computeEntitlementUsage(daily, null, [ago(HOUR)], NOW, [
            { createdAt: ago(2 * HOUR), weight: 0.1 },
            { createdAt: ago(3 * HOUR), weight: 0.1 },
            { createdAt: ago(30 * HOUR), weight: 0.1 },
        ]);
        expect(usage.used).toBe(1.2);
        expect(usage.resetsAt).toEqual(new Date(ago(3 * HOUR).getTime() + WINDOW_MS.DAY));
    });
});
