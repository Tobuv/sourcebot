import 'server-only';
import { Job, Worker } from "bullmq";
import { createLogger, env } from "@sourcebot/shared";
import { __unsafePrisma } from "@/prisma";
import { DEEPSEARCH_CANCEL_CHANNEL, DEEPSEARCH_QUEUE_NAME } from "../constants";
import { createRedisConnection } from "../redis.server";
import { publishSnapshot } from "../runtime/events";
import { runQuestion } from "../runtime/runQuestion";
import { notifySlackQuestionFinished } from "../slack/events.server";
import type { DeepSearchJobData } from "./queue";

const logger = createLogger('deepsearch-worker');

const runningControllers = new Map<string, AbortController>();

let worker: Worker<DeepSearchJobData> | undefined;

/**
 * Claims a queued question. Returns false if the question is no longer queued
 * (e.g. canceled before it started, or already claimed).
 */
const claimQuestion = async (questionId: string) => {
    const { count } = await __unsafePrisma.deepSearchQuestion.updateMany({
        where: { id: questionId, state: 'QUEUED' },
        data: { state: 'PROCESSING', startedAt: new Date() },
    });
    return count === 1;
};

const processJob = async (job: Job<DeepSearchJobData>) => {
    const { questionId } = job.data;
    if (!await claimQuestion(questionId)) {
        logger.info(`Question ${questionId} is no longer queued; skipping.`);
        return;
    }

    const controller = new AbortController();
    runningControllers.set(questionId, controller);
    try {
        logger.info(`Researching question ${questionId}`);
        await runQuestion(questionId, controller.signal);
    } finally {
        runningControllers.delete(questionId);
        // Questions asked from Slack get their answer posted to the thread.
        await notifySlackQuestionFinished(questionId).catch((error) => logger.error(`Failed to notify Slack about ${questionId}`, error));
    }
};

/**
 * Marks questions left in PROCESSING by a previous (crashed) worker as failed.
 */
const recoverStaleQuestions = async () => {
    const staleBefore = new Date(Date.now() - env.DEEPSEARCH_MAX_DURATION_MS - 60_000);
    const stale = await __unsafePrisma.deepSearchQuestion.findMany({
        where: { state: 'PROCESSING', startedAt: { lt: staleBefore } },
        select: { id: true },
    });
    for (const { id } of stale) {
        await __unsafePrisma.deepSearchQuestion.update({
            where: { id },
            data: {
                state: 'ERROR',
                errorCode: 'ERROR_INTERNAL',
                errorMessage: 'The research was interrupted.',
                finishedAt: new Date(),
            },
        });
        await publishSnapshot({
            questionId: id,
            version: Number.MAX_SAFE_INTEGER,
            state: 'ERROR',
            sources: [],
            stepCount: 0,
            errorCode: 'ERROR_INTERNAL',
            errorMessage: 'The research was interrupted.',
        }).catch(() => undefined);
    }
    if (stale.length > 0) {
        logger.warn(`Marked ${stale.length} interrupted Deep Search question(s) as failed.`);
    }
};

/**
 * Starts the Deep Search worker in this process. Idempotent.
 */
export const startDeepSearchWorker = async () => {
    if (worker) {
        return;
    }

    worker = new Worker<DeepSearchJobData>(DEEPSEARCH_QUEUE_NAME, processJob, {
        connection: createRedisConnection(),
        concurrency: env.DEEPSEARCH_WORKER_CONCURRENCY,
        // Agent runs are long; give the worker plenty of time before a job is considered stalled.
        lockDuration: 5 * 60 * 1000,
        stalledInterval: 5 * 60 * 1000,
        maxStalledCount: 0,
    });
    worker.on('failed', (job, error) => {
        logger.error(`Deep Search job ${job?.id} failed`, error);
    });

    const subscriber = createRedisConnection();
    await subscriber.subscribe(DEEPSEARCH_CANCEL_CHANNEL);
    subscriber.on('message', (_channel, questionId: string) => {
        runningControllers.get(questionId)?.abort(new Error('Canceled'));
    });

    await recoverStaleQuestions().catch((error) => logger.error('Failed to recover stale Deep Search questions', error));
    setInterval(() => {
        recoverStaleQuestions().catch((error) => logger.error('Failed to recover stale Deep Search questions', error));
    }, 5 * 60 * 1000).unref();

    logger.info(`Deep Search worker started (concurrency ${env.DEEPSEARCH_WORKER_CONCURRENCY}).`);
};
