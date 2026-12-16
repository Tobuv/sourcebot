import { convertLLMOutputToPortableMarkdown } from "@/features/deepSearch/message/utils";
import type { LedgerEntry, LedgerFile } from "../types";
import type { FanoutEstimate } from "../fanout/types";
import { markdownToMrkdwn, truncateMrkdwn } from "./mrkdwn";

/** Maximum length of an answer posted to Slack; longer answers link to the app. */
export const MAX_SLACK_ANSWER_LENGTH = 3_500;

/** Formats the result of a finished question for Slack. */
export const formatSlackAnswer = ({
    conversationUrl,
    state,
    answer,
    errorMessage,
    sources,
    artifacts,
}: {
    conversationUrl: string;
    state: string;
    answer?: string | null;
    errorMessage?: string | null;
    sources: LedgerEntry[];
    artifacts: { name: string, url: string }[];
}) => {
    if (state === 'ERROR') {
        return `:warning: The research failed${errorMessage ? `: ${errorMessage}` : '.'} <${conversationUrl}|Open the conversation>`;
    }
    if (state === 'CANCELED') {
        return `:no_entry_sign: The research was canceled. <${conversationUrl}|Open the conversation>`;
    }

    const files = sources.filter((entry): entry is LedgerFile => entry.type === 'file');
    const markdown = convertLLMOutputToPortableMarkdown(answer ?? '', new URL(conversationUrl).origin, files).trim();
    const { text, truncated } = truncateMrkdwn(markdownToMrkdwn(markdown || '(empty answer)'), MAX_SLACK_ANSWER_LENGTH);

    const parts = [text];
    if (truncated) {
        parts.push(`<${conversationUrl}|Read the full answer>`);
    }
    if (artifacts.length > 0) {
        parts.push(`Exported files: ${artifacts.map((artifact) => `<${artifact.url}|${artifact.name}>`).join(', ')}`);
    }
    const searches = sources.filter((entry) => entry.type === 'search').length;
    parts.push(`_${searches} search(es) · ${files.length} file(s) read · <${conversationUrl}|View in NexusCode>_`);
    return parts.join('\n\n');
};

/** Asks the owner of a question to review the pilot of a batch of sub-tasks in the app. */
export const formatSlackApprovalRequest = ({
    conversationUrl,
    description,
    pilotItems,
    totalItems,
    estimate,
}: {
    conversationUrl: string;
    description: string;
    pilotItems: number;
    totalItems: number;
    estimate?: FanoutEstimate;
}) => {
    const remaining = estimate?.remainingItems ?? totalItems - pilotItems;
    const expected = estimate && estimate.tokensPerItem > 0
        ? ` (about ${estimate.tokens.toLocaleString('en-US')} tokens${estimate.cost.length > 0 ? `, ${estimate.cost.map(({ currency, amount }) => `${amount.toFixed(2)} ${currency}`).join(' + ')}` : ''}, ${Math.max(1, Math.round(estimate.durationMs / 60_000))} min)`
        : '';
    return [
        pilotItems > 0
            ? `:pause_button: The research ran a pilot of ${pilotItems} of the ${totalItems} items of "${description}" and waits for your approval to run the remaining ${remaining}${expected}.`
            : `:pause_button: The research waits for your approval to run a batch of ${totalItems} items, "${description}"${expected}.`,
        `<${conversationUrl}|Review the pilot's results and decide>. Without a decision within 24 hours, the remaining items are not run.`,
    ].join('\n');
};
