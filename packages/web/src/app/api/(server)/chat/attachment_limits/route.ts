'use server';

import { getAttachmentLimitsForOrg } from "@/features/chat/attachmentLimits.server";
import type { AttachmentLimits } from "@/features/chat/attachments";
import { apiHandler } from "@/lib/apiHandler";
import { serviceErrorResponse } from "@/lib/serviceError";
import { isServiceError } from "@/lib/utils";
import { sew } from "@/middleware/sew";
import { withOptionalAuth } from "@/middleware/withAuth";

export type GetAttachmentLimitsResponse = AttachmentLimits;

/** The text attachment size limits configured for Ask (internal, used by the chat box). */
export const GET = apiHandler(async () => {
    const result = await sew(() =>
        withOptionalAuth(async ({ org }) => getAttachmentLimitsForOrg(org))
    );
    if (isServiceError(result)) {
        return serviceErrorResponse(result);
    }
    return Response.json(result satisfies GetAttachmentLimitsResponse);
});
