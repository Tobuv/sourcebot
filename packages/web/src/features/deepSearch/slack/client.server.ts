import 'server-only';
import { env } from "@sourcebot/shared";

/** Whether the Slack integration is configured. */
export const isSlackEnabled = () => !!(env.DEEPSEARCH_SLACK_BOT_TOKEN && env.DEEPSEARCH_SLACK_SIGNING_SECRET);

type SlackResponse = { ok: boolean, error?: string } & Record<string, unknown>;

export class SlackApiError extends Error {
    constructor(public readonly method: string, public readonly code: string) {
        super(`Slack API ${method} failed: ${code}`);
    }
}

/**
 * Calls a Slack Web API method with the bot token.
 * @see https://api.slack.com/web
 */
const callSlack = async <T extends SlackResponse>(method: string, params: Record<string, unknown>, { form = false } = {}): Promise<T> => {
    const url = `${env.DEEPSEARCH_SLACK_API_URL.replace(/\/+$/, '')}/${method}`;
    const response = await fetch(url, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${env.DEEPSEARCH_SLACK_BOT_TOKEN}`,
            'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json; charset=utf-8',
        },
        // Some read methods (e.g. users.info) only accept form-encoded arguments.
        body: form
            ? new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)])).toString()
            : JSON.stringify(params),
        signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
        throw new SlackApiError(method, `HTTP ${response.status}`);
    }
    const body = await response.json() as T;
    if (!body.ok) {
        throw new SlackApiError(method, body.error ?? 'unknown_error');
    }
    return body;
};

/** Posts a message (in a thread when `threadTs` is set). Returns the message's ts. */
export const postSlackMessage = async ({ channel, threadTs, text }: { channel: string, threadTs?: string, text: string }) => {
    const result = await callSlack<SlackResponse & { ts: string }>('chat.postMessage', {
        channel,
        thread_ts: threadTs,
        text,
        mrkdwn: true,
        unfurl_links: false,
        unfurl_media: false,
    });
    return result.ts;
};

/** Updates a message posted by the bot. */
export const updateSlackMessage = async ({ channel, ts, text }: { channel: string, ts: string, text: string }) => {
    await callSlack('chat.update', { channel, ts, text });
};

/**
 * Returns the email address of a Slack user. Requires the `users:read.email`
 * scope. Undefined for bots and users without a visible email.
 */
export const getSlackUserEmail = async (userId: string): Promise<string | undefined> => {
    const result = await callSlack<SlackResponse & { user?: { is_bot?: boolean, profile?: { email?: string } } }>('users.info', { user: userId }, { form: true });
    if (result.user?.is_bot) {
        return undefined;
    }
    return result.user?.profile?.email || undefined;
};
