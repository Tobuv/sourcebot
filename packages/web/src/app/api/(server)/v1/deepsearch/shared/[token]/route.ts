import { NextRequest } from "next/server";
import { apiHandler } from "@/lib/apiHandler";
import { getConversation } from "@/features/deepSearch/service";
import { respond } from "../../respond";

/**
 * GET /api/v1/deepsearch/shared/{token}
 *
 * Returns a conversation shared by link.
 */
// eslint-disable-next-line authz/require-auth-wrapper -- delegates to getConversation() which calls withOptionalAuth
export const GET = apiHandler(async (request: NextRequest, { params }: { params: Promise<{ token: string }> }) => {
    const { token } = await params;
    const includeMessages = request.nextUrl.searchParams.get('include') === 'messages';
    return respond(await getConversation({ shareToken: token }, { includeMessages }));
});
