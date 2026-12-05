import { cancelRun } from "@/features/sweep/sweep.server";
import { sweepResponse } from "@/features/sweep/routeUtils";
import { sew } from "@/middleware/sew";
import { withAuth } from "@/middleware/withAuth";
import { apiHandler } from "@/lib/apiHandler";
import { NextRequest } from "next/server";

export const POST = apiHandler(async (_request: NextRequest, { params }: { params: Promise<{ runId: string }> }) => {
    const { runId } = await params;
    return sweepResponse(await sew(() => withAuth(async ({ user, org, prisma }) => {
        const ctx = { user, org, prisma };
        return cancelRun({ runId, ctx });
    })));
});
