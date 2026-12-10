import { convertLLMOutputToPortableMarkdown } from "@/features/deepSearch/message/utils";
import type { LedgerEntry, LedgerFile } from "../types";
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
