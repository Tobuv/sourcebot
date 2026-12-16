import { NextRequest } from "next/server";
import { apiHandler } from "@/lib/apiHandler";
import { requestBodySchemaValidationError, serviceErrorResponse } from "@/lib/serviceError";
import { decideFanoutApproval } from "@/features/deepSearch/service";
import { fanoutApprovalRequestSchema } from "@/features/deepSearch/schemas";
import { respond } from "../../../respond";

/**
 * POST /api/v1/deepsearch/conversations/{id}/approval
 *
 * Decides on the batch of sub-tasks (deep mode) that waits for approval after
 * its pilot: run the rest of it, or don't (with a comment for the agent).
 */
// eslint-disable-next-line authz/require-auth-wrapper -- delegates to decideFanoutApproval() which calls withOptionalAuth
export const POST = apiHandler(async (request: NextRequest, { params }: { params: Promise<{ conversationId: string }> }) => {
    const { conversationId } = await params;
    const parsed = fanoutApprovalRequestSchema.safeParse(await request.json().catch(() => undefined));
    if (!parsed.success) {
        return serviceErrorResponse(requestBodySchemaValidationError(parsed.error));
    }
    return respond(await decideFanoutApproval(conversationId, parsed.data));
});
