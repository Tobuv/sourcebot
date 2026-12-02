'use server';

import { searchCommits } from "@/features/commitSearch/api";
import { commitSearchRequestSchema } from "@/features/commitSearch/types";
import { apiHandler } from "@/lib/apiHandler";
import { requestBodySchemaValidationError, serviceErrorResponse } from "@/lib/serviceError";
import { isServiceError } from "@/lib/utils";
import { NextRequest } from "next/server";

// eslint-disable-next-line authz/require-auth-wrapper -- delegates to searchCommits() which calls withOptionalAuth
export const POST = apiHandler(async (request: NextRequest) => {
    const body = await request.json();
    const parsed = await commitSearchRequestSchema.safeParseAsync(body);
    if (!parsed.success) {
        return serviceErrorResponse(requestBodySchemaValidationError(parsed.error));
    }

    const response = await searchCommits(parsed.data);
    if (isServiceError(response)) {
        return serviceErrorResponse(response);
    }

    return Response.json(response);
});
