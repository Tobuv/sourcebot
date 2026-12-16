import 'server-only';
import { Prisma } from "@sourcebot/db";
import { createLogger } from "@sourcebot/shared";
import { __unsafePrisma } from "@/prisma";
import type { DeepSearchMessage } from "../types";
import { enqueueQuestion } from "../worker/queue";
import { getActiveBatchSummaries } from "../fanout/summary.server";
import type { Budget } from "./budget";
import { getRunProgress, publishQuestionState, type SnapshotPublisher } from "./events";
import type { SourceLedger } from "./ledger";
import type { PendingToolCall, ToolCallResult } from "./resume";

const logger = createLogger('deepsearch-pause');

/** States of a question whose run is paused. */
export const PAUSED_STATES = ['WAITING', 'AWAITING_APPROVAL'] as const;
export type PausedState = typeof PAUSED_STATES[number];

/** What a tool that pauses the run returns for a call. */
export type PausingToolOutcome =
    | ToolCallResult
    /** The result is not ready: the run pauses in this state until it is. */
    | { type: 'wait', state: PausedState };

/**
 * A tool without `execute` whose calls are answered outside of the agent loop
 * (e.g. `fan_out` runs a batch of sub-agents in the background). When the
 * agent calls it, the run pauses until the result is ready and is then
 * resumed with the result filled in.
 */
export type PausingTool = {
    /**
     * Returns the result of a call, or that the run must wait for it. Called
     * when the agent made the call and again whenever the run resumes, so it
     * must be idempotent (start the background work only once).
     */
    settle: (call: PendingToolCall) => Promise<PausingToolOutcome>;
};

export type SettledCalls = {
    /** Results of the calls that are ready, by tool call id. */
    results: Map<string, ToolCallResult>;
    /** Set when a call is not ready: the state the question waits in. Approval wins over waiting. */
    wait?: PausedState;
};

/**
 * Settles the pending calls of pausing tools (calls of other tools are
 * ignored). A tool that throws answers its call with the error.
 */
export const settlePendingCalls = async (calls: PendingToolCall[], tools: Record<string, PausingTool>): Promise<SettledCalls> => {
    const results = new Map<string, ToolCallResult>();
    let wait: PausedState | undefined;
    for (const call of calls) {
        const tool = tools[call.toolName];
        if (!tool) {
            continue;
        }
        let outcome: PausingToolOutcome;
        try {
            outcome = await tool.settle(call);
        } catch (error) {
            outcome = { type: 'error', errorText: error instanceof Error ? error.message : String(error) };
        }
        if (outcome.type === 'wait') {
            wait = wait === 'AWAITING_APPROVAL' ? wait : outcome.state;
        } else {
            results.set(call.toolCallId, outcome);
        }
    }
    return { results, wait };
};

/**
 * Pauses a running question: stores its progress and puts it in a paused
 * state. Returns false if the question is no longer running (e.g. canceled).
 */
export const pauseQuestion = async ({
    questionId,
    state,
    message,
    ledger,
    budget,
    publisher,
}: {
    questionId: string;
    state: PausedState;
    message: DeepSearchMessage;
    ledger: SourceLedger;
    budget: Budget;
    publisher: SnapshotPublisher;
}) => {
    const { count } = await __unsafePrisma.deepSearchQuestion.updateMany({
        where: { id: questionId, state: 'PROCESSING' },
        data: {
            state,
            messages: [message] as unknown as Prisma.InputJsonValue,
            sources: ledger.entries as unknown as Prisma.InputJsonValue,
            stepCount: budget.usage.steps,
            ...getRunProgress(budget),
        },
    });
    if (count === 0) {
        return false;
    }
    const fanout = await getActiveBatchSummaries(questionId);
    publisher.update({
        state,
        message,
        sources: ledger.entries,
        stepCount: budget.usage.steps,
        ...(fanout.length > 0 ? { fanout } : {}),
    }, { force: true });
    await publisher.flush();
    logger.info(`Question ${questionId} paused (${state}).`);
    return true;
};

/**
 * Resumes a paused question: queues a run that continues where the agent
 * stopped. Does nothing (returns false) if the question is not paused, e.g.
 * because it was canceled or already resumed: callers may race.
 */
export const resumeQuestion = async (questionId: string) => {
    const { count } = await __unsafePrisma.deepSearchQuestion.updateMany({
        where: { id: questionId, state: { in: [...PAUSED_STATES] } },
        data: { state: 'QUEUED' },
    });
    if (count === 0) {
        return false;
    }
    try {
        await enqueueQuestion(questionId, { resume: true });
    } catch (error) {
        logger.error(`Failed to enqueue the resumed question ${questionId}`, error);
        await __unsafePrisma.deepSearchQuestion.updateMany({
            where: { id: questionId, state: 'QUEUED' },
            data: { state: 'ERROR', errorCode: 'ERROR_INTERNAL', errorMessage: 'Failed to schedule the research.', finishedAt: new Date() },
        });
    }
    await publishQuestionState(questionId).catch((error) => logger.warn(`Failed to publish the state of ${questionId}`, error));
    logger.info(`Question ${questionId} resumed.`);
    return true;
};

/**
 * Switches a paused question between waiting for its background work and
 * waiting for the user's approval.
 */
export const setPausedState = async (questionId: string, state: PausedState) => {
    const { count } = await __unsafePrisma.deepSearchQuestion.updateMany({
        where: { id: questionId, state: { in: PAUSED_STATES.filter((paused) => paused !== state) } },
        data: { state },
    });
    if (count > 0) {
        await publishQuestionState(questionId).catch((error) => logger.warn(`Failed to publish the state of ${questionId}`, error));
    }
    return count > 0;
};
