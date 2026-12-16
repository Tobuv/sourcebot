import 'server-only';
import { Queue } from "bullmq";
import { DEEPSEARCH_FANOUT_CANCEL_CHANNEL, DEEPSEARCH_FANOUT_QUEUE_NAME } from "../constants";
import { createRedisConnection, getRedis } from "../redis.server";

export type FanoutJobData = {
    itemId: string;
};

/** Pilot items run before the items of batches that were already approved. */
const PILOT_PRIORITY = 1;
const ITEM_PRIORITY = 10;

let queue: Queue<FanoutJobData> | undefined;

const getFanoutQueue = () => {
    if (!queue) {
        queue = new Queue<FanoutJobData>(DEEPSEARCH_FANOUT_QUEUE_NAME, {
            connection: createRedisConnection(),
            defaultJobOptions: {
                // Retries are decided per item (see the fan-out worker).
                attempts: 1,
                removeOnComplete: { age: 24 * 60 * 60, count: 10_000 },
                removeOnFail: { age: 7 * 24 * 60 * 60 },
            },
        });
    }
    return queue;
};

/**
 * Queues items of a batch. The first job of an item has the item's id as job
 * id, so queuing it twice runs it once; `retry` queues another run (an item
 * only runs while it is pending, so duplicates are harmless).
 */
export const enqueueFanoutItems = async (
    itemIds: string[],
    { pilot = false, retry = false, delayMs }: { pilot?: boolean, retry?: boolean, delayMs?: number } = {},
) => {
    if (itemIds.length === 0) {
        return;
    }
    const suffix = retry ? `-${Date.now()}` : '';
    await getFanoutQueue().addBulk(itemIds.map((itemId) => ({
        name: 'item',
        data: { itemId },
        opts: {
            jobId: `${itemId}${suffix}`,
            priority: pilot ? PILOT_PRIORITY : ITEM_PRIORITY,
            ...(delayMs ? { delay: delayMs } : {}),
        },
    })));
};

/** Asks the workers to stop the running items of a batch. */
export const publishFanoutCancel = async (batchId: string) => {
    await getRedis().publish(DEEPSEARCH_FANOUT_CANCEL_CHANNEL, batchId);
};
