import { NextRequest } from "next/server";
import { apiHandler } from "@/lib/apiHandler";
import { cancelConversation } from "@/features/deepSearch/service";
import { respond } from "../../../respond";

/**
 * POST /api/v1/deepsearch/conversations/{id}/cancel
 *
 * Cancels the question being researched. Partial results are kept.
 */
// eslint-disable-next-line authz/require-auth-wrapper -- delegates to cancelConversation() which calls withOptionalAuth
export const POST = apiHandler(async (_request: NextRequest, { params }: { params: Promise<{ conversationId: string }> }) => {
    const { conversationId } = await params;
    return respond(await cancelConversation(conversationId));
});
