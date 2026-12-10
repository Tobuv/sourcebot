import { NextRequest } from "next/server";
import { apiHandler } from "@/lib/apiHandler";
import { updateConversationSharing } from "@/features/deepSearch/service";
import { respond } from "../../../../respond";

/**
 * POST /api/v1/deepsearch/conversations/{id}/share/reset — invalidates the
 * current share link and creates a new one.
 */
// eslint-disable-next-line authz/require-auth-wrapper -- delegates to updateConversationSharing() which calls withOptionalAuth
export const POST = apiHandler(async (_request: NextRequest, { params }: { params: Promise<{ conversationId: string }> }) => {
    const { conversationId } = await params;
    return respond(await updateConversationSharing(conversationId, 'reset'));
});
