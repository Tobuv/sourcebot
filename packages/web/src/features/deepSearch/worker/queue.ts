import 'server-only';
import { Queue } from "bullmq";
import { DEEPSEARCH_CANCEL_CHANNEL, DEEPSEARCH_QUEUE_NAME } from "../constants";
import { createRedisConnection, getRedis } from "../redis.server";

export type DeepSearchJobData = {
    questionId: string;
};

let queue: Queue<DeepSearchJobData> | undefined;

const getQueue = () => {
    if (!queue) {
        queue = new Queue<DeepSearchJobData>(DEEPSEARCH_QUEUE_NAME, {
            connection: createRedisConnection(),
            defaultJobOptions: {
                // Agent runs are expensive: never retry them automatically.
                attempts: 1,
                removeOnComplete: { age: 24 * 60 * 60, count: 1000 },
                removeOnFail: { age: 7 * 24 * 60 * 60 },
            },
        });
    }
    return queue;
};

/**
 * Enqueues a question for research. The job id of the first run is the
 * question id, so a question can only be started once; a paused or
 * interrupted question is resumed by a new job (`resume`).
 */
export const enqueueQuestion = async (questionId: string, { resume = false }: { resume?: boolean } = {}) => {
    await getQueue().add(resume ? 'resume' : 'research', { questionId }, {
        jobId: resume ? `${questionId}-resume-${Date.now()}` : questionId,
    });
};

/**
 * Asks the worker running the question (if any) to stop.
 */
export const publishCancel = async (questionId: string) => {
    await getRedis().publish(DEEPSEARCH_CANCEL_CHANNEL, questionId);
    // Remove the job if it has not started yet.
    const job = await getQueue().getJob(questionId);
    if (job && await job.isWaiting()) {
        await job.remove();
    }
};
