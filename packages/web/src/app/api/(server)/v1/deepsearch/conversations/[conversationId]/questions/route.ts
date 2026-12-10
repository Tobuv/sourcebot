import { NextRequest } from "next/server";
import { apiHandler } from "@/lib/apiHandler";
import { requestBodySchemaValidationError, serviceErrorResponse } from "@/lib/serviceError";
import { addQuestion } from "@/features/deepSearch/service";
import { addQuestionRequestSchema } from "@/features/deepSearch/schemas";
import { getQuestionSource, respond } from "../../../respond";

/**
 * POST /api/v1/deepsearch/conversations/{id}/questions
 *
 * Asks a follow-up question in a conversation.
 */
// eslint-disable-next-line authz/require-auth-wrapper -- delegates to addQuestion() which calls withOptionalAuth
export const POST = apiHandler(async (request: NextRequest, { params }: { params: Promise<{ conversationId: string }> }) => {
    const { conversationId } = await params;
    const parsed = addQuestionRequestSchema.safeParse(await request.json().catch(() => undefined));
    if (!parsed.success) {
        return serviceErrorResponse(requestBodySchemaValidationError(parsed.error));
    }
    return respond(await addQuestion(conversationId, parsed.data, { source: getQuestionSource(request) }), 202);
});
