import { NextRequest } from "next/server";
import { apiHandler } from "@/lib/apiHandler";
import { deleteConversation, getConversation } from "@/features/deepSearch/service";
import { respond } from "../../respond";

type Params = { params: Promise<{ conversationId: string }> };

/**
 * GET /api/v1/deepsearch/conversations/{id}
 *
 * Returns a conversation with its questions, answers and sources.
 * Pass `include=messages` to also get the agent's message parts (tool calls, reasoning).
 */
// eslint-disable-next-line authz/require-auth-wrapper -- delegates to getConversation() which calls withOptionalAuth
export const GET = apiHandler(async (request: NextRequest, { params }: Params) => {
    const { conversationId } = await params;
    const includeMessages = request.nextUrl.searchParams.get('include') === 'messages';
    return respond(await getConversation({ conversationId }, { includeMessages }));
});

/**
 * DELETE /api/v1/deepsearch/conversations/{id}
 */
// eslint-disable-next-line authz/require-auth-wrapper -- delegates to deleteConversation() which calls withOptionalAuth
export const DELETE = apiHandler(async (_request: NextRequest, { params }: Params) => {
    const { conversationId } = await params;
    return respond(await deleteConversation(conversationId));
});
