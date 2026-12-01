import { describe, expect, test, vi } from 'vitest';

vi.mock('@sourcebot/db', () => ({
    ScipIndexStatus: { PENDING: 'PENDING', IN_PROGRESS: 'IN_PROGRESS', COMPLETED: 'COMPLETED', FAILED: 'FAILED' },
}));

const { FAILED_RETRY_AFTER_MS, getFailureCount, isAutoRetryExhausted, shouldAutoIndex } = await import('./retryPolicy');

const now = Date.UTC(2026, 0, 1, 12);
const longAgo = new Date(now - FAILED_RETRY_AFTER_MS - 1);
const recently = new Date(now - 1000);
const options = { now, maxConsecutiveFailures: 3 };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const index = (status: string, updatedAt: Date, failureCount = 0, indexer = 'scip-go') => ({ indexer, status: status as any, updatedAt, failureCount });

describe('shouldAutoIndex', () => {
    test('indexes commits without any index', () => {
        expect(shouldAutoIndex([], options)).toBe(true);
    });

    test('skips running and completed indexes', () => {
        expect(shouldAutoIndex([index('IN_PROGRESS', longAgo)], options)).toBe(false);
        expect(shouldAutoIndex([index('PENDING', longAgo)], options)).toBe(false);
        expect(shouldAutoIndex([index('COMPLETED', longAgo)], options)).toBe(false);
    });

    test('retries failures after an hour', () => {
        expect(shouldAutoIndex([index('FAILED', recently, 1)], options)).toBe(false);
        expect(shouldAutoIndex([index('FAILED', longAgo, 1)], options)).toBe(true);
        expect(shouldAutoIndex([index('FAILED', longAgo, 2)], options)).toBe(true);
    });

    test('stops retrying after the maximum number of consecutive failures', () => {
        expect(shouldAutoIndex([index('FAILED', longAgo, 3)], options)).toBe(false);
        expect(shouldAutoIndex([index('FAILED', longAgo, 7)], options)).toBe(false);
    });

    test('retries forever when the maximum is 0', () => {
        expect(shouldAutoIndex([index('FAILED', longAgo, 50)], { now, maxConsecutiveFailures: 0 })).toBe(true);
    });

    test('retries when one indexer still has retries left', () => {
        expect(shouldAutoIndex([
            index('COMPLETED', longAgo, 0, 'scip-typescript'),
            index('FAILED', longAgo, 3, 'scip-java'),
            index('FAILED', longAgo, 1, 'scip-go'),
        ], options)).toBe(true);
        expect(shouldAutoIndex([
            index('COMPLETED', longAgo, 0, 'scip-typescript'),
            index('FAILED', longAgo, 3, 'scip-java'),
        ], options)).toBe(false);
    });

    test('ignores failures of indexers that also completed (failed manual re-run)', () => {
        expect(shouldAutoIndex([
            index('COMPLETED', longAgo, 0, 'scip-go'),
            index('FAILED', longAgo, 1, 'scip-go'),
        ], options)).toBe(false);
    });
});

describe('failure counting', () => {
    test('treats failures recorded before the counter existed as one failure', () => {
        expect(getFailureCount(index('FAILED', longAgo, 0))).toBe(1);
        expect(getFailureCount(index('COMPLETED', longAgo, 0))).toBe(0);
        expect(isAutoRetryExhausted(index('FAILED', longAgo, 0), 1)).toBe(true);
        expect(isAutoRetryExhausted(index('COMPLETED', longAgo, 9), 1)).toBe(false);
    });
});
