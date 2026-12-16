import type { ConversationResponse } from "../schemas";
import { isQuestionSettled } from "./format";

type QuestionState = ConversationResponse['questions'][number]['state'];

const POLL_INTERVAL_MS = 1_500;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Waits until a question finishes (or waits for its owner's approval) or the deadline passes. Polls the question's
 * state only; the caller loads the full conversation afterwards.
 */
export const waitForQuestion = async (
    questionId: string,
    deadline: number,
    loadState: (id: string) => Promise<string | undefined>,
    { now = Date.now, intervalMs = POLL_INTERVAL_MS }: { now?: () => number, intervalMs?: number } = {},
) => {
    while (now() < deadline) {
        const state = await loadState(questionId);
        if (!state || isQuestionSettled(state as QuestionState)) {
            return true;
        }
        await sleep(Math.min(intervalMs, Math.max(0, deadline - now())));
    }
    return false;
};
