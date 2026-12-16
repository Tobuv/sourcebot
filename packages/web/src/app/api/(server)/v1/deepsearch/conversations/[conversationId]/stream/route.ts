import { NextRequest } from "next/server";
import { apiHandler } from "@/lib/apiHandler";
import { missingQueryParam, serviceErrorResponse } from "@/lib/serviceError";
import { isServiceError } from "@/lib/utils";
import { openQuestionStream } from "@/features/deepSearch/service";
import { getLatestSnapshot } from "@/features/deepSearch/runtime/events";
import { questionUpdatesChannel, TERMINAL_QUESTION_STATES } from "@/features/deepSearch/constants";
import { createRedisConnection } from "@/features/deepSearch/redis.server";
import type { QuestionSnapshot } from "@/features/deepSearch/types";

export const dynamic = 'force-dynamic';

const HEARTBEAT_INTERVAL_MS = 15_000;
const TERMINAL_STATES = new Set<QuestionSnapshot['state']>(TERMINAL_QUESTION_STATES);

/**
 * GET /api/v1/deepsearch/conversations/{id}/stream?questionId=...
 *
 * Server-Sent Events stream of a question's progress. Each `snapshot` event
 * carries the full current state of the question (message parts, sources,
 * state), so clients can reconnect at any time without missing anything.
 * The stream ends after the question reaches a terminal state, or with a
 * `denied` event when a viewer other than the owner loses access because the
 * research touched a repository they cannot access.
 */
// eslint-disable-next-line authz/require-auth-wrapper -- delegates to openQuestionStream() which calls withOptionalAuth
export const GET = apiHandler(async (request: NextRequest, { params }: { params: Promise<{ conversationId: string }> }) => {
    const { conversationId } = await params;
    const questionId = request.nextUrl.searchParams.get('questionId');
    const shareToken = request.nextUrl.searchParams.get('shareToken') ?? undefined;
    if (!questionId) {
        return serviceErrorResponse(missingQueryParam('questionId'));
    }

    // Authorizes the caller; later snapshots are read from Redis directly and checked with `canView`.
    const opened = await openQuestionStream({ conversationId, questionId, shareToken });
    if (isServiceError(opened)) {
        return serviceErrorResponse(opened);
    }
    const { snapshot: initial, canView } = opened;

    const encoder = new TextEncoder();
    const subscriber = createRedisConnection();
    let heartbeat: NodeJS.Timeout | undefined;
    let closed = false;

    const stream = new ReadableStream<Uint8Array>({
        start: async (controller) => {
            let lastVersion = -1;

            const close = () => {
                if (closed) {
                    return;
                }
                closed = true;
                clearInterval(heartbeat);
                subscriber.disconnect();
                try {
                    controller.close();
                } catch {
                    // Already closed.
                }
            };

            const send = async (snapshot: QuestionSnapshot) => {
                if (closed || snapshot.version <= lastVersion && !TERMINAL_STATES.has(snapshot.state)) {
                    return;
                }
                if (!await canView(snapshot).catch(() => false)) {
                    if (!closed) {
                        controller.enqueue(encoder.encode(`event: denied\ndata: {}\n\n`));
                    }
                    close();
                    return;
                }
                if (closed || snapshot.version <= lastVersion && !TERMINAL_STATES.has(snapshot.state)) {
                    return;
                }
                lastVersion = snapshot.version;
                controller.enqueue(encoder.encode(`event: snapshot\nid: ${snapshot.version}\ndata: ${JSON.stringify(snapshot)}\n\n`));
                if (TERMINAL_STATES.has(snapshot.state)) {
                    close();
                }
            };

            request.signal.addEventListener('abort', close);

            subscriber.on('message', async () => {
                const snapshot = await getLatestSnapshot(questionId).catch(() => undefined);
                if (snapshot) {
                    await send(snapshot);
                }
            });
            await subscriber.subscribe(questionUpdatesChannel(questionId));

            // Send the initial snapshot after subscribing so that no update is missed.
            await send(initial);
            const latest = await getLatestSnapshot(questionId).catch(() => undefined);
            if (latest && latest.version > initial.version) {
                await send(latest);
            }

            heartbeat = setInterval(() => {
                if (!closed) {
                    controller.enqueue(encoder.encode(`: heartbeat\n\n`));
                }
            }, HEARTBEAT_INTERVAL_MS);
        },
        cancel: () => {
            closed = true;
            clearInterval(heartbeat);
            subscriber.disconnect();
        },
    });

    return new Response(stream, {
        headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no',
        },
    });
});
