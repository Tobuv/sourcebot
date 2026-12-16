import { convertLLMOutputToPortableMarkdown } from "@/features/deepSearch/message/utils";
import type { ConversationResponse, ConversationSummary } from "../schemas";
import type { LedgerEntry, LedgerFile } from "../types";

type Question = ConversationResponse['questions'][number];

/** Maximum number of files listed per question. */
const MAX_FILES_LISTED = 30;

export const isQuestionFinished = (state: Question['state']) => state === 'COMPLETED' || state === 'ERROR' || state === 'CANCELED';

/** Whether waiting for a question is pointless: it finished, or it waits for the owner. */
export const isQuestionSettled = (state: Question['state']) => isQuestionFinished(state) || state === 'AWAITING_APPROVAL';

/** The batches of sub-tasks of a paused question, e.g. ` ("Check X": 40 of 120 items done)`. */
const describeBatches = (question: Question) => {
    const batches = question.fanout ?? [];
    if (batches.length === 0) {
        return '';
    }
    return ` (${batches.map((batch) => {
        if (batch.state !== 'AWAITING_APPROVAL') {
            return `"${batch.description}": ${batch.finishedItems} of ${batch.totalItems} items done`;
        }
        const estimate = batch.pilot?.estimate;
        const cost = estimate?.cost.map(({ currency, amount }) => `${amount.toFixed(2)} ${currency}`).join(' + ');
        const ran = batch.pilotItems > 0 ? `a pilot of ${batch.finishedItems} of ${batch.totalItems} items ran` : `${batch.totalItems} items, none run yet`;
        return `"${batch.description}": ${ran}${estimate && estimate.tokensPerItem > 0
            ? `; the remaining ${estimate.remainingItems} items need about ${estimate.tokens} tokens${cost ? ` (${cost})` : ''} and ${Math.max(1, Math.round(estimate.durationMs / 60_000))} minute(s)`
            : ''}`;
    }).join('; ')})`;
};

/** Origin of the app (e.g. `https://sourcebot.example.com`), derived from a conversation URL. */
const getBaseUrl = (conversationUrl: string) => {
    try {
        return new URL(conversationUrl).origin;
    } catch {
        return '';
    }
};

const formatSources = (sources: LedgerEntry[]) => {
    const searches = sources.filter((entry) => entry.type === 'search').length;
    const files = sources.filter((entry): entry is LedgerFile => entry.type === 'file');
    const lines = [`Sources: ${searches} search(es), ${files.length} file(s) read.`];
    for (const file of files.slice(0, MAX_FILES_LISTED)) {
        lines.push(`- ${file.repo}/${file.path}`);
    }
    if (files.length > MAX_FILES_LISTED) {
        lines.push(`- … and ${files.length - MAX_FILES_LISTED} more`);
    }
    return lines.join('\n');
};

/**
 * Formats one question of a conversation for an MCP client: the answer as
 * portable markdown (file references become links), or the reason there is
 * none, followed by exported files and sources.
 */
export const formatQuestionForMcp = (question: Question, conversationUrl: string) => {
    const sources = (question.sources ?? []) as LedgerEntry[];
    const files = sources.filter((entry): entry is LedgerFile => entry.type === 'file');
    const parts: string[] = [];

    if (question.state === 'COMPLETED' && question.answer) {
        parts.push(convertLLMOutputToPortableMarkdown(question.answer, getBaseUrl(conversationUrl), files).trim());
    } else if (question.state === 'ERROR') {
        parts.push(`The research failed${question.error ? `: ${question.error.message}` : '.'}`);
    } else if (question.state === 'CANCELED') {
        parts.push('The research was canceled before it finished.');
    } else if (question.state === 'AWAITING_APPROVAL') {
        parts.push(`The research is paused (${question.stepCount} step(s) so far): it waits for its owner to approve the next batch of sub-tasks${describeBatches(question)} in the web app (${conversationUrl}).`);
    } else if (question.state === 'WAITING') {
        parts.push(`The research is in progress (${question.stepCount} step(s) so far): it waits for a batch of sub-tasks running in the background${describeBatches(question)}.`);
    } else {
        parts.push(`The research is still ${question.state === 'QUEUED' ? 'queued' : `in progress (${question.stepCount} step(s) so far)`}.`);
    }

    if (question.artifacts.length > 0) {
        parts.push(['Exported files:', ...question.artifacts.map((artifact) => `- ${artifact.name} (${artifact.mimeType}, ${artifact.size} bytes): ${artifact.url}`)].join('\n'));
    }
    if (sources.length > 0) {
        parts.push(formatSources(sources));
    }
    return parts.join('\n\n');
};

const formatHeader = (conversation: ConversationResponse) => [
    `Conversation: ${conversation.title ?? 'Untitled'}`,
    `ID: ${conversation.id}`,
    `URL: ${conversation.url}`,
].join('\n');

/**
 * Formats the result of the `deepsearch` tool: the latest question of the
 * conversation, and how to follow up or poll.
 */
export const formatDeepSearchResult = (conversation: ConversationResponse) => {
    const question = conversation.questions[conversation.questions.length - 1];
    if (!question) {
        return formatHeader(conversation);
    }
    const footer = isQuestionFinished(question.state)
        ? `To ask a follow-up question, call \`deepsearch\` again with \`conversation\` set to "${conversation.id}".`
        : question.state === 'AWAITING_APPROVAL'
            ? `The research does not continue until its owner approves the next step at ${conversation.url}. Afterwards, call \`deepsearch_read\` with \`conversation\` set to "${conversation.id}" to get the answer.`
            : `Deep Search keeps researching in the background (${question.mode === 'deep' ? 'deep mode can take up to a few hours' : 'usually a few minutes'}). Call \`deepsearch_read\` with \`conversation\` set to "${conversation.id}" later to get the answer, or open the URL.`;
    return [
        formatHeader(conversation),
        `State: ${question.state}`,
        '',
        formatQuestionForMcp(question, conversation.url),
        '',
        footer,
    ].join('\n');
};

/** Formats a whole conversation for the `deepsearch_read` tool. */
export const formatConversationForMcp = (conversation: ConversationResponse) => {
    const turns = conversation.questions.map((question, index) => [
        `## Question ${index + 1} (${question.state})`,
        '',
        question.question,
        '',
        `### Answer`,
        '',
        formatQuestionForMcp(question, conversation.url),
    ].join('\n'));
    return [formatHeader(conversation), '', ...turns].join('\n');
};

/** Formats conversation summaries for the `deepsearch_list` tool. */
export const formatConversationListForMcp = (conversations: ConversationSummary[], query?: string) => {
    if (conversations.length === 0) {
        return query ? `No Deep Search conversations match "${query}".` : 'You have no Deep Search conversations yet.';
    }
    return conversations.map((conversation) => {
        const latest = conversation.latestQuestion
            ? `\n  Latest question (${conversation.latestState ?? 'unknown'}): ${truncateLine(conversation.latestQuestion, 200)}`
            : '';
        return `- ${conversation.title ?? 'Untitled'} (id: ${conversation.id}, updated ${conversation.updatedAt})\n  ${conversation.url}${latest}`;
    }).join('\n');
};

const truncateLine = (text: string, max: number) => {
    const line = text.replace(/\s+/g, ' ').trim();
    return line.length > max ? `${line.slice(0, max)}…` : line;
};
