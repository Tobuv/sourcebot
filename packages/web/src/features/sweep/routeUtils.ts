import 'server-only';

import { serviceErrorResponse } from "@/lib/serviceError";
import { ServiceError } from "@/lib/serviceError";
import { isServiceError } from "@/lib/utils";

/** Turns the result of a sweep route (data, a Response or a service error) into a response. */
export const sweepResponse = <T>(result: T | ServiceError): Response => {
    if (isServiceError(result)) {
        return serviceErrorResponse(result);
    }
    if (result instanceof Response) {
        return result;
    }
    return Response.json(result);
};
