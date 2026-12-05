import { getChatSweep, getSweepAccess, getSweepView, isSweepEnabled } from "@/features/sweep/sweep.server";
import { sweepResponse } from "@/features/sweep/routeUtils";
import { sew } from "@/middleware/sew";
import { withAuth } from "@/middleware/withAuth";
import { apiHandler } from "@/lib/apiHandler";
import { NextRequest } from "next/server";

/** The latest sweep of a chat (or null). */
export const GET = apiHandler(async (_request: NextRequest, { params }: { params: Promise<{ chatId: string }> }) => {
    const { chatId } = await params;
    return sweepResponse(await sew(() => withAuth(async ({ user, org, prisma }) => {
        const ctx = { user, org, prisma };
        const sweep = await getChatSweep(chatId, ctx);
        if (!sweep || !(await getSweepAccess(sweep, ctx))) {
            return { enabled: isSweepEnabled(), view: null };
        }
        return { enabled: isSweepEnabled(), view: await getSweepView(sweep.id, ctx) };
    })));
});
