import { getSweepView } from "@/features/sweep/sweep.server";
import { sweepResponse } from "@/features/sweep/routeUtils";
import { sew } from "@/middleware/sew";
import { withAuth } from "@/middleware/withAuth";
import { apiHandler } from "@/lib/apiHandler";
import { NextRequest } from "next/server";

export const GET = apiHandler(async (_request: NextRequest, { params }: { params: Promise<{ sweepId: string }> }) => {
    const { sweepId } = await params;
    return sweepResponse(await sew(() => withAuth(async ({ user, org, prisma }) => {
        const ctx = { user, org, prisma };
        return getSweepView(sweepId, ctx);
    })));
});
