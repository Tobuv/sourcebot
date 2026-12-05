import { listRecords, sampleRecords } from "@/features/sweep/sweep.server";
import { sweepResponse } from "@/features/sweep/routeUtils";
import { sew } from "@/middleware/sew";
import { withAuth } from "@/middleware/withAuth";
import { apiHandler } from "@/lib/apiHandler";
import { queryParamsSchemaValidationError, serviceErrorResponse } from "@/lib/serviceError";
import { NextRequest } from "next/server";
import { z } from "zod";

const querySchema = z.object({
    stage: z.string().min(1),
    repo: z.string().optional(),
    path: z.string().optional(),
    page: z.coerce.number().int().positive().default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(50),
    /** When set, returns a random sample of up to `sample` records per repository instead. */
    sample: z.coerce.number().int().min(1).max(20).optional(),
});

export const GET = apiHandler(async (request: NextRequest, { params }: { params: Promise<{ runId: string }> }) => {
    const { runId } = await params;
    const raw = Object.fromEntries(Object.keys(querySchema.shape).map((key) => [key, request.nextUrl.searchParams.get(key) ?? undefined]));
    const parsed = querySchema.safeParse(raw);
    if (!parsed.success) {
        return serviceErrorResponse(queryParamsSchemaValidationError(parsed.error));
    }
    const { stage, repo, path, page, pageSize, sample } = parsed.data;
    return sweepResponse(await sew(() => withAuth(async ({ user, org, prisma }) => {
        const ctx = { user, org, prisma };
        if (sample) {
            const records = await sampleRecords({ runId, stage, perRepo: sample, ctx });
            return Array.isArray(records) ? { total: records.length, records } : records;
        }
        return listRecords({ runId, stage, repo, path, page, pageSize, ctx });
    })));
});
