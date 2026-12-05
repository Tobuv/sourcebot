import { getDerivedRows } from "@/features/sweep/sweep.server";
import { sweepResponse } from "@/features/sweep/routeUtils";
import { sew } from "@/middleware/sew";
import { withAuth } from "@/middleware/withAuth";
import { apiHandler } from "@/lib/apiHandler";
import { queryParamsSchemaValidationError, serviceErrorResponse } from "@/lib/serviceError";
import { NextRequest } from "next/server";
import { z } from "zod";

const querySchema = z.object({
    name: z.string().min(1).default('comparison'),
    page: z.coerce.number().int().positive().default(1),
    pageSize: z.coerce.number().int().min(1).max(500).default(100),
});

export const GET = apiHandler(async (request: NextRequest, { params }: { params: Promise<{ runId: string }> }) => {
    const { runId } = await params;
    const raw = Object.fromEntries(Object.keys(querySchema.shape).map((key) => [key, request.nextUrl.searchParams.get(key) ?? undefined]));
    const parsed = querySchema.safeParse(raw);
    if (!parsed.success) {
        return serviceErrorResponse(queryParamsSchemaValidationError(parsed.error));
    }
    return sweepResponse(await sew(() => withAuth(async ({ user, org, prisma }) => {
        const ctx = { user, org, prisma };
        return getDerivedRows({ runId, ...parsed.data, ctx });
    })));
});
