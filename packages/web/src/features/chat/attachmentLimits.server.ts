import 'server-only';

import { SINGLE_TENANT_ORG_ID } from "@/lib/constants";
import { getOrgMetadata } from "@/lib/utils";
import { __unsafePrisma } from "@/prisma";
import { Org } from "@sourcebot/db";
import { AttachmentLimits, DEFAULT_ATTACHMENT_LIMITS, resolveAttachmentLimits } from "./attachments";

export const getAttachmentLimitsForOrg = (org: Org): AttachmentLimits =>
    resolveAttachmentLimits(getOrgMetadata(org)?.chatAttachmentLimits);

/**
 * The attachment limits of the (single tenant) org. Not user specific, so it can
 * be read before the request is authenticated (e.g. to reject oversized requests).
 */
export const getAttachmentLimits = async (): Promise<AttachmentLimits> => {
    const org = await __unsafePrisma.org.findUnique({ where: { id: SINGLE_TENANT_ORG_ID } });
    return org ? getAttachmentLimitsForOrg(org) : DEFAULT_ATTACHMENT_LIMITS;
}
