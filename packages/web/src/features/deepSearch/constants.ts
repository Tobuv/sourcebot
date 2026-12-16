export const DEEPSEARCH_QUEUE_NAME = 'deepsearch';
/** Queue of the items of fan_out batches (one job per item). */
export const DEEPSEARCH_FANOUT_QUEUE_NAME = 'deepsearch-fanout';
export const DEEPSEARCH_AGENT_SOURCE = 'sourcebot-deepsearch-agent';

/** Redis key holding the latest snapshot of a question being researched. */
export const questionSnapshotKey = (questionId: string) => `deepsearch:q:${questionId}:snapshot`;
/** Redis pub/sub channel notified whenever a new snapshot is available. */
export const questionUpdatesChannel = (questionId: string) => `deepsearch:q:${questionId}:updates`;
/** Redis pub/sub channel used to cancel a running question. */
export const DEEPSEARCH_CANCEL_CHANNEL = 'deepsearch:cancel';
/** Channel on which the ids of stopped fan_out batches are published, to stop their running items. */
export const DEEPSEARCH_FANOUT_CANCEL_CHANNEL = 'deepsearch:fanout:cancel';

/** How long snapshots of finished questions are kept in Redis. */
export const SNAPSHOT_TTL_SECONDS = 60 * 60;
/** Minimum interval between two published snapshots. */
export const SNAPSHOT_PUBLISH_INTERVAL_MS = 300;
/** Minimum interval between two writes of the running question to the database. */
export const SNAPSHOT_PERSIST_INTERVAL_MS = 2000;

/** Hard cap on a single tool output passed to the model. */
export const MAX_TOOL_OUTPUT_CHARS = 20_000;

/**
 * Search scopes larger than this are not listed in full in prompts and error
 * messages: the agent lists them with `list_repos` when it needs the names.
 */
export const MAX_LISTED_SCOPE_REPOS = 30;

/** States of a question that has not finished yet (including paused ones). */
export const ACTIVE_QUESTION_STATES = ['QUEUED', 'PROCESSING', 'WAITING', 'AWAITING_APPROVAL'] as const;
/**
 * States of a question that holds one of its asker's concurrent runs. A
 * question awaiting approval holds none: it can wait for a day, and the
 * limit is checked when the user approves it.
 */
export const RUNNING_QUESTION_STATES = ['QUEUED', 'PROCESSING', 'WAITING'] as const satisfies readonly typeof ACTIVE_QUESTION_STATES[number][];
/** States of a finished question. */
export const TERMINAL_QUESTION_STATES = ['COMPLETED', 'ERROR', 'CANCELED'] as const;
/** Whether a question in this state has not finished yet. */
export const isActiveState = (state: string) => (ACTIVE_QUESTION_STATES as readonly string[]).includes(state);
