import { auth } from "@/auth";
import { getSweepView, isSweepEnabled } from "@/features/sweep/sweep.server";
import { SweepReport } from "@/features/sweep/components/sweepReport";
import { authenticatedPage } from "@/middleware/authenticatedPage";
import { isServiceError } from "@/lib/utils";
import { notFound } from "next/navigation";
import { TopBar } from "../../components/topBar";

type PageProps = {
    params: Promise<{ sweepId: string }>;
};

/** The report of a sweep (排查报告): plan, coverage, comparison, records and exports. */
export default authenticatedPage<PageProps>(async ({ user, org, prisma }, { params }) => {
    if (!isSweepEnabled()) {
        return notFound();
    }
    const { sweepId } = await params;
    // Checks access server side; the client component loads the data through the API.
    const view = await getSweepView(sweepId, { user, org, prisma });
    if (isServiceError(view)) {
        return notFound();
    }
    const session = await auth();
    return (
        <div className="flex flex-col min-h-screen w-full">
            <TopBar homePath="/chat" session={session} />
            <SweepReport sweepId={sweepId} />
        </div>
    );
});
