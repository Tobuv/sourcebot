import { createHmac, timingSafeEqual } from "crypto";

/** Requests older than this are rejected to prevent replay attacks. */
export const MAX_REQUEST_AGE_SECONDS = 5 * 60;

/**
 * Verifies the signature of a request from Slack.
 * @see https://api.slack.com/authentication/verifying-requests-from-slack
 */
export const verifySlackSignature = ({
    signingSecret,
    timestamp,
    signature,
    rawBody,
    nowSeconds = Math.floor(Date.now() / 1000),
}: {
    signingSecret: string;
    timestamp: string | null;
    signature: string | null;
    rawBody: string;
    nowSeconds?: number;
}): boolean => {
    if (!timestamp || !signature || !/^\d+$/.test(timestamp)) {
        return false;
    }
    if (Math.abs(nowSeconds - Number(timestamp)) > MAX_REQUEST_AGE_SECONDS) {
        return false;
    }
    const expected = `v0=${createHmac('sha256', signingSecret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`;
    const a = Buffer.from(expected);
    const b = Buffer.from(signature);
    return a.length === b.length && timingSafeEqual(a, b);
};

/** Computes a Slack request signature (used in tests and local tooling). */
export const signSlackRequest = (signingSecret: string, timestamp: string, rawBody: string) =>
    `v0=${createHmac('sha256', signingSecret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`;
