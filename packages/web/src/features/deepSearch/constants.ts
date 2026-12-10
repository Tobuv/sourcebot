export const DEEPSEARCH_QUEUE_NAME = 'deepsearch';
export const DEEPSEARCH_AGENT_SOURCE = 'sourcebot-deepsearch-agent';

/** Redis key holding the latest snapshot of a question being researched. */
export const questionSnapshotKey = (questionId: string) => `deepsearch:q:${questionId}:snapshot`;
/** Redis pub/sub channel notified whenever a new snapshot is available. */
export const questionUpdatesChannel = (questionId: string) => `deepsearch:q:${questionId}:updates`;
/** Redis pub/sub channel used to cancel a running question. */
export const DEEPSEARCH_CANCEL_CHANNEL = 'deepsearch:cancel';

/** How long snapshots of finished questions are kept in Redis. */
export const SNAPSHOT_TTL_SECONDS = 60 * 60;
/** Minimum interval between two published snapshots. */
export const SNAPSHOT_PUBLISH_INTERVAL_MS = 300;
/** Minimum interval between two writes of the running question to the database. */
export const SNAPSHOT_PERSIST_INTERVAL_MS = 2000;

/** Hard cap on a single tool output passed to the model. */
export const MAX_TOOL_OUTPUT_CHARS = 60_000;
