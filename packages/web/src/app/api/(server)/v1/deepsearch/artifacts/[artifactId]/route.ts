import { NextRequest } from "next/server";
import { apiHandler } from "@/lib/apiHandler";
import { getArtifactForViewer } from "@/features/deepSearch/service";
import { serviceErrorResponse } from "@/lib/serviceError";
import { isServiceError } from "@/lib/utils";

type Params = { params: Promise<{ artifactId: string }> };

/**
 * GET /api/v1/deepsearch/artifacts/{id}
 *
 * Downloads a file exported by a Deep Search analysis. Viewers of a shared
 * conversation pass its `shareToken`. Pass `download=1` to get it as an
 * attachment; otherwise it is served inline (e.g. for SVG charts in <img>).
 */
// eslint-disable-next-line authz/require-auth-wrapper -- delegates to getArtifactForViewer() which calls withOptionalAuth
export const GET = apiHandler(async (request: NextRequest, { params }: Params) => {
    const { artifactId } = await params;
    const shareToken = request.nextUrl.searchParams.get('shareToken') ?? undefined;
    const result = await getArtifactForViewer({ artifactId, shareToken });
    if (isServiceError(result)) {
        return serviceErrorResponse(result);
    }

    const disposition = request.nextUrl.searchParams.get('download') === '1' ? 'attachment' : 'inline';
    return new Response(result.content, {
        headers: {
            'Content-Type': `${result.mimeType}; charset=utf-8`,
            'Content-Disposition': `${disposition}; filename*=UTF-8''${encodeURIComponent(result.name)}`,
            // Exported files are untrusted (an SVG can contain scripts): never
            // let them run or be interpreted as another type.
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'private, max-age=300',
        },
    });
});
