import { confirmPlan } from "@/features/sweep/sweep.server";
import { sweepResponse } from "@/features/sweep/routeUtils";
import { sew } from "@/middleware/sew";
import { withAuth } from "@/middleware/withAuth";
import { apiHandler } from "@/lib/apiHandler";
import { requestBodySchemaValidationError, serviceErrorResponse } from "@/lib/serviceError";
import { NextRequest } from "next/server";
import { z } from "zod";

const bodySchema = z.object({
    version: z.number().int().positive(),
    planHash: z.string().min(1),
});

/** Confirms a plan version and starts a run. Only the user can call this (the agent has no tool for it). */
export const POST = apiHandler(async (request: NextRequest, { params }: { params: Promise<{ sweepId: string }> }) => {
    const { sweepId } = await params;
    const parsed = bodySchema.safeParse(await request.json());
    if (!parsed.success) {
        return serviceErrorResponse(requestBodySchemaValidationError(parsed.error));
    }
    return sweepResponse(await sew(() => withAuth(async ({ user, org, prisma }) => {
        const ctx = { user, org, prisma };
        return confirmPlan({ sweepId, ...parsed.data, ctx });
    })));
});
