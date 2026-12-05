import { checkExportAccess } from "@/features/sweep/sweep.server";
import { sweepResponse } from "@/features/sweep/routeUtils";
import { sew } from "@/middleware/sew";
import { withAuth } from "@/middleware/withAuth";
import { exportRunFromWorker } from "@/features/sweep/workerClient";
import { apiHandler } from "@/lib/apiHandler";
import { queryParamsSchemaValidationError, serviceErrorResponse, unexpectedError } from "@/lib/serviceError";
import { NextRequest } from "next/server";
import { z } from "zod";

const querySchema = z.object({
    format: z.enum(['xlsx', 'csv']).default('xlsx'),
    table: z.string().optional(),
});

export const GET = apiHandler(async (request: NextRequest, { params }: { params: Promise<{ runId: string }> }) => {
    const { runId } = await params;
    const raw = Object.fromEntries(Object.keys(querySchema.shape).map((key) => [key, request.nextUrl.searchParams.get(key) ?? undefined]));
    const parsed = querySchema.safeParse(raw);
    if (!parsed.success) {
        return serviceErrorResponse(queryParamsSchemaValidationError(parsed.error));
    }
    const { format, table } = parsed.data;
    return sweepResponse(await sew(() => withAuth(async ({ user, org, prisma }) => {
        const ctx = { user, org, prisma };
        const access = await checkExportAccess(runId, ctx);
        if ('statusCode' in access) {
            return access;
        }
        try {
            const upstream = await exportRunFromWorker(runId, format, table);
            const fileName = `sweep-${runId}${table ? `-${table}` : ''}.${format}`;
            return new Response(upstream.body, {
                headers: {
                    'Content-Type': upstream.headers.get('Content-Type') ?? 'application/octet-stream',
                    'Content-Disposition': `attachment; filename="${fileName}"`,
                },
            });
        } catch (error) {
            return unexpectedError(error instanceof Error ? error.message : String(error));
        }
    })));
});
