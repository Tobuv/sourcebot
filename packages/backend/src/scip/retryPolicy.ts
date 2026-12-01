import { ScipIndexStatus } from "@sourcebot/db";

/** Failed indexes are retried automatically once this much time has passed. */
export const FAILED_RETRY_AFTER_MS = 1000 * 60 * 60;

type IndexState = {
    indexer: string;
    status: ScipIndexStatus;
    updatedAt: Date;
    failureCount: number;
};

/**
 * Consecutive failures recorded on a failed index. Rows created before the
 * counter existed have 0 but represent at least one failure.
 */
export const getFailureCount = (index: Pick<IndexState, 'status' | 'failureCount'>) =>
    index.status === ScipIndexStatus.FAILED ? Math.max(index.failureCount, 1) : 0;

/** True when automatic retries for this failed index have been used up. */
export const isAutoRetryExhausted = (index: Pick<IndexState, 'status' | 'failureCount'>, maxConsecutiveFailures: number) =>
    index.status === ScipIndexStatus.FAILED &&
    maxConsecutiveFailures > 0 &&
    getFailureCount(index) >= maxConsecutiveFailures;

/** True when a failed index should be retried by the scheduler now. */
export const isAutoRetryable = (index: IndexState, { now, maxConsecutiveFailures }: { now: number; maxConsecutiveFailures: number }) =>
    index.status === ScipIndexStatus.FAILED &&
    index.updatedAt.getTime() <= now - FAILED_RETRY_AFTER_MS &&
    !isAutoRetryExhausted(index, maxConsecutiveFailures);

/**
 * Decides whether the scheduler should (re-)index a commit, given the indexes that
 * already exist for it: index when there are none, skip while one is running, and
 * otherwise only when a failed index is due for an automatic retry. A failure is
 * ignored when the same indexer also has a completed index for the commit (e.g. a
 * manual re-run failed): automatic runs never re-run completed indexers.
 */
export const shouldAutoIndex = (indexes: IndexState[], options: { now: number; maxConsecutiveFailures: number }) => {
    if (indexes.length === 0) {
        return true;
    }
    if (indexes.some((index) => index.status === ScipIndexStatus.PENDING || index.status === ScipIndexStatus.IN_PROGRESS)) {
        return false;
    }
    const completedIndexers = new Set(indexes
        .filter((index) => index.status === ScipIndexStatus.COMPLETED)
        .map((index) => index.indexer));
    return indexes.some((index) => !completedIndexers.has(index.indexer) && isAutoRetryable(index, options));
}
