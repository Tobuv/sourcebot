import { NextRequest } from "next/server";
import { apiHandler } from "@/lib/apiHandler";
import { queryParamsSchemaValidationError, requestBodySchemaValidationError, serviceErrorResponse } from "@/lib/serviceError";
import { createConversation, listConversations } from "@/features/deepSearch/service";
import { createConversationRequestSchema, listConversationsQuerySchema } from "@/features/deepSearch/schemas";
import { getQuestionSource, respond } from "../respond";

/**
 * POST /api/v1/deepsearch/conversations
 *
 * Creates a conversation and starts researching its first question. The
 * research runs asynchronously: poll GET /api/v1/deepsearch/conversations/{id}
 * until the question reaches a terminal state (COMPLETED, ERROR or CANCELED).
 */
// eslint-disable-next-line authz/require-auth-wrapper -- delegates to createConversation() which calls withOptionalAuth
export const POST = apiHandler(async (request: NextRequest) => {
    const parsed = createConversationRequestSchema.safeParse(await request.json().catch(() => undefined));
    if (!parsed.success) {
        return serviceErrorResponse(requestBodySchemaValidationError(parsed.error));
    }
    return respond(await createConversation(parsed.data, { source: getQuestionSource(request) }), 202);
});

/**
 * GET /api/v1/deepsearch/conversations?query=&limit=&cursor=
 *
 * Lists your conversations, most recently updated first.
 */
// eslint-disable-next-line authz/require-auth-wrapper -- delegates to listConversations() which calls withOptionalAuth
export const GET = apiHandler(async (request: NextRequest) => {
    const parsed = listConversationsQuerySchema.safeParse(Object.fromEntries(request.nextUrl.searchParams));
    if (!parsed.success) {
        return serviceErrorResponse(queryParamsSchemaValidationError(parsed.error));
    }
    return respond(await listConversations(parsed.data));
});
