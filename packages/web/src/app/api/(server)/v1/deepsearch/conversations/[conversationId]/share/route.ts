import { NextRequest } from "next/server";
import { apiHandler } from "@/lib/apiHandler";
import { updateConversationSharing } from "@/features/deepSearch/service";
import { respond } from "../../../respond";

type Params = { params: Promise<{ conversationId: string }> };

/**
 * POST /api/v1/deepsearch/conversations/{id}/share — enables link sharing.
 */
// eslint-disable-next-line authz/require-auth-wrapper -- delegates to updateConversationSharing() which calls withOptionalAuth
export const POST = apiHandler(async (_request: NextRequest, { params }: Params) => {
    const { conversationId } = await params;
    return respond(await updateConversationSharing(conversationId, 'enable'));
});

/**
 * DELETE /api/v1/deepsearch/conversations/{id}/share — disables link sharing.
 */
// eslint-disable-next-line authz/require-auth-wrapper -- delegates to updateConversationSharing() which calls withOptionalAuth
export const DELETE = apiHandler(async (_request: NextRequest, { params }: Params) => {
    const { conversationId } = await params;
    return respond(await updateConversationSharing(conversationId, 'disable'));
});
