import { serviceErrorResponse } from "@/lib/serviceError";
import { isServiceError } from "@/lib/utils";
import { ServiceError } from "@/lib/serviceError";
import { DeepSearchQuestionSource, deepSearchQuestionSources } from "@/features/deepSearch/types";
import { NextRequest } from "next/server";

export const respond = <T>(result: T | ServiceError, status = 200) => {
    if (isServiceError(result)) {
        return serviceErrorResponse(result);
    }
    return Response.json(result, { status });
};

/**
 * Determines where a request comes from (web app, MCP, ...). Defaults to `api`.
 */
export const getQuestionSource = (request: NextRequest): DeepSearchQuestionSource => {
    const header = request.headers.get('X-Sourcebot-Client-Source');
    if (header === 'sourcebot-web-client') {
        return 'web';
    }
    return (deepSearchQuestionSources as readonly string[]).includes(header ?? '')
        ? header as DeepSearchQuestionSource
        : 'api';
};
