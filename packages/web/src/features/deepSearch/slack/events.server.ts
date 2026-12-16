import 'server-only';
import { createLogger, env } from "@sourcebot/shared";
import { __unsafePrisma } from "@/prisma";
import { runAsUser } from "@/middleware/withAuth";
import { isServiceError } from "@/lib/utils";
import { SINGLE_TENANT_ORG_ID } from "@/lib/constants";
import { addQuestion, createConversation, getArtifactUrl, getConversationUrl } from "../service";
import type { LedgerEntry } from "../types";
import { getRedis } from "../redis.server";
import { isActiveState } from "../constants";
import { getSlackUserEmail, isSlackEnabled, postSlackMessage } from "./client.server";
import { formatSlackAnswer, formatSlackApprovalRequest } from "./format";
import { getBatchSpec } from "../fanout/summary.server";
import { stripMention } from "./text";

const logger = createLogger('deepsearch-slack');

/**
 * An `app_mention` event.
 * @see https://api.slack.com/events/app_mention
 */
export type SlackAppMentionEvent = {
    type: 'app_mention';
    user?: string;
    bot_id?: string;
    text: string;
    ts: string;
    thread_ts?: string;
    channel: string;
};

const HELP_TEXT = 'Mention me with a question about the code, e.g. "@NexusCode how do services authenticate requests?". I research it with Deep Search and reply in this thread; mention me again in the thread to ask a follow-up.';

/**
 * Handles a mention of the bot: maps the Slack user to a Sourcebot user by
 * email and asks Deep Search on their behalf, in a new conversation or (in a
 * thread that already has one) as a follow-up. The answer is posted to the
 * thread when the research finishes (see `notifySlackQuestionFinished`).
 */
export const handleAppMention = async (event: SlackAppMentionEvent, { teamId, botUserId }: { teamId: string, botUserId?: string }) => {
    const threadTs = event.thread_ts ?? event.ts;
    const reply = (text: string) => postSlackMessage({ channel: event.channel, threadTs, text });

    // Ignore other bots (and ourselves) to avoid loops.
    if (!event.user || event.bot_id) {
        return;
    }

    const question = stripMention(event.text, botUserId);
    if (!question) {
        await reply(HELP_TEXT);
        return;
    }

    const email = await getSlackUserEmail(event.user);
    if (!email) {
        await reply(':warning: I could not read your email address from Slack, so I cannot tell which NexusCode account is yours. (The Slack app needs the `users:read.email` scope.)');
        return;
    }
    const user = await __unsafePrisma.user.findFirst({
        where: {
            email: { equals: email, mode: 'insensitive' },
            orgs: { some: { orgId: SINGLE_TENANT_ORG_ID } },
        },
        select: { id: true },
    });
    if (!user) {
        await reply(`:warning: There is no NexusCode account with your Slack email address (${email}). Sign in to ${env.AUTH_URL} with that address, then ask again.`);
        return;
    }

    const thread = await __unsafePrisma.deepSearchSlackThread.findUnique({
        where: { teamId_channelId_threadTs: { teamId, channelId: event.channel, threadTs } },
        include: { conversation: { select: { id: true, createdById: true } } },
    });
    if (thread && thread.conversation.createdById !== user.id) {
        await reply(':warning: Only the person who started the Deep Search in this thread can ask follow-up questions here. Mention me in a new message (outside this thread) to start your own.');
        return;
    }

    // Everything below runs as the mapped user: permissions, repository
    // access and usage limits apply exactly as in the app.
    const result = await runAsUser({ userId: user.id }, () => thread
        ? addQuestion(thread.conversation.id, { question }, { source: 'slack' })
        : createConversation({ question }, { source: 'slack' }));
    if (isServiceError(result)) {
        await reply(`:warning: ${result.message}`);
        return;
    }

    if (!thread) {
        await __unsafePrisma.deepSearchSlackThread.upsert({
            where: { teamId_channelId_threadTs: { teamId, channelId: event.channel, threadTs } },
            create: { teamId, channelId: event.channel, threadTs, conversationId: result.id },
            update: {},
        });
    }

    await reply(`:mag: Researching… I will reply in this thread when the answer is ready. <${getConversationUrl(result.id)}|Follow the progress>`);

    // The research may already have finished (e.g. failed immediately) before
    // the thread was recorded; make sure the result is posted.
    const latest = result.questions[result.questions.length - 1];
    if (latest) {
        const current = await __unsafePrisma.deepSearchQuestion.findUnique({ where: { id: latest.id }, select: { state: true } });
        if (current && !isActiveState(current.state)) {
            await notifySlackQuestionFinished(latest.id);
        }
    }
};

/**
 * Posts the result of a finished question to its Slack thread, if it was
 * asked from Slack. Safe to call more than once: the result is posted once.
 */
export const notifySlackQuestionFinished = async (questionId: string) => {
    if (!isSlackEnabled()) {
        return;
    }
    const question = await __unsafePrisma.deepSearchQuestion.findUnique({
        where: { id: questionId },
        include: {
            artifacts: { select: { id: true, name: true } },
            conversation: { select: { id: true, slackThreads: true } },
        },
    });
    if (!question || question.source !== 'slack' || isActiveState(question.state)) {
        return;
    }
    const thread = question.conversation.slackThreads[0];
    if (!thread) {
        return;
    }

    // Post once, even when the worker and the event handler both get here.
    const first = await getRedis().set(`deepsearch:slack:notified:${questionId}`, '1', 'EX', 7 * 24 * 60 * 60, 'NX');
    if (first !== 'OK') {
        return;
    }

    const text = formatSlackAnswer({
        conversationUrl: getConversationUrl(question.conversation.id),
        state: question.state,
        answer: question.answer,
        errorMessage: question.errorMessage,
        sources: (question.sources ?? []) as LedgerEntry[],
        artifacts: question.artifacts.map((artifact) => ({ name: artifact.name, url: getArtifactUrl(artifact.id) })),
    });
    try {
        await postSlackMessage({ channel: thread.channelId, threadTs: thread.threadTs, text });
    } catch (error) {
        logger.error(`Failed to post the answer of ${questionId} to Slack`, error);
    }
};

/**
 * Tells the Slack thread of a question that a batch of its sub-tasks waits
 * for the owner's approval (they decide in the app). Posted once per batch.
 */
export const notifySlackApprovalNeeded = async (batchId: string) => {
    if (!isSlackEnabled()) {
        return;
    }
    const batch = await __unsafePrisma.deepSearchFanoutBatch.findUnique({
        where: { id: batchId },
        include: { question: { select: { source: true, conversation: { select: { id: true, slackThreads: true } } } } },
    });
    if (!batch || batch.state !== 'AWAITING_APPROVAL' || batch.question.source !== 'slack') {
        return;
    }
    const thread = batch.question.conversation.slackThreads[0];
    if (!thread) {
        return;
    }
    const first = await getRedis().set(`deepsearch:slack:approval:${batchId}`, '1', 'EX', 2 * 24 * 60 * 60, 'NX');
    if (first !== 'OK') {
        return;
    }
    const text = formatSlackApprovalRequest({
        conversationUrl: getConversationUrl(batch.question.conversation.id),
        description: batch.description,
        pilotItems: batch.finishedItems,
        totalItems: batch.totalItems,
        estimate: getBatchSpec(batch).estimate,
    });
    try {
        await postSlackMessage({ channel: thread.channelId, threadTs: thread.threadTs, text });
    } catch (error) {
        logger.error(`Failed to ask for the approval of fan-out batch ${batchId} in Slack`, error);
    }
};
