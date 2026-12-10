import { after, NextRequest } from "next/server";
import { StatusCodes } from "http-status-codes";
import { createLogger, env } from "@sourcebot/shared";
import { isSlackEnabled } from "@/features/deepSearch/slack/client.server";
import { handleAppMention, SlackAppMentionEvent } from "@/features/deepSearch/slack/events.server";
import { verifySlackSignature } from "@/features/deepSearch/slack/signature";

const logger = createLogger('deepsearch-slack-events');

/** Recently handled event ids (Slack may deliver an event more than once). */
const recentEventIds = new Map<string, number>();
const EVENT_ID_TTL_MS = 60 * 60 * 1000;

const isDuplicateEvent = (eventId: string | undefined) => {
    if (!eventId) {
        return false;
    }
    const now = Date.now();
    for (const [id, seenAt] of recentEventIds) {
        if (now - seenAt > EVENT_ID_TTL_MS) {
            recentEventIds.delete(id);
        }
    }
    if (recentEventIds.has(eventId)) {
        return true;
    }
    recentEventIds.set(eventId, now);
    return false;
};

type SlackEnvelope =
    | { type: 'url_verification', challenge: string }
    | {
        type: 'event_callback';
        team_id: string;
        event_id?: string;
        event: { type: string } & Record<string, unknown>;
        authorizations?: { user_id?: string, is_bot?: boolean }[];
    };

/**
 * Slack Events API endpoint of the Deep Search Slack app.
 * @see https://api.slack.com/apis/events-api
 */
// eslint-disable-next-line authz/require-auth-wrapper -- authenticated by the Slack request signature; questions run as the mapped user through runAsUser
export const POST = async (request: NextRequest) => {
    if (!isSlackEnabled()) {
        return new Response('The Slack integration is not configured.', { status: StatusCodes.NOT_FOUND });
    }

    const rawBody = await request.text();
    const valid = verifySlackSignature({
        signingSecret: env.DEEPSEARCH_SLACK_SIGNING_SECRET!,
        timestamp: request.headers.get('x-slack-request-timestamp'),
        signature: request.headers.get('x-slack-signature'),
        rawBody,
    });
    if (!valid) {
        return new Response('Invalid signature.', { status: StatusCodes.UNAUTHORIZED });
    }

    let envelope: SlackEnvelope;
    try {
        envelope = JSON.parse(rawBody) as SlackEnvelope;
    } catch {
        return new Response('Invalid body.', { status: StatusCodes.BAD_REQUEST });
    }

    if (envelope.type === 'url_verification') {
        return Response.json({ challenge: envelope.challenge });
    }

    // Slack retries when we do not answer within 3 seconds. The first delivery
    // is being handled in the background, so retries are acknowledged only.
    if (request.headers.get('x-slack-retry-num')) {
        return new Response(null, { status: StatusCodes.OK });
    }

    if (envelope.type === 'event_callback' && envelope.event.type === 'app_mention' && !isDuplicateEvent(envelope.event_id)) {
        const event = envelope.event as unknown as SlackAppMentionEvent;
        const botUserId = envelope.authorizations?.find((authorization) => authorization.is_bot)?.user_id ?? envelope.authorizations?.[0]?.user_id;
        // Answer Slack right away; the mention is handled after the response is sent.
        after(async () => {
            try {
                await handleAppMention(event, { teamId: envelope.team_id, botUserId });
            } catch (error) {
                logger.error('Failed to handle a Slack mention', error);
            }
        });
    }

    return new Response(null, { status: StatusCodes.OK });
};
