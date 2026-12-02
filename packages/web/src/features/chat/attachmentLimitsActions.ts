'use server';

import { getOrgMetadata } from "@/lib/utils";
import { requestBodySchemaValidationError, ServiceError } from "@/lib/serviceError";
import { sew } from "@/middleware/sew";
import { withAuth } from "@/middleware/withAuth";
import { withMinimumOrgRole } from "@/middleware/withMinimumOrgRole";
import { OrgRole } from "@sourcebot/db";
import { createLogger } from "@sourcebot/shared";
import { AttachmentLimits, attachmentLimitsSchema, DEFAULT_ATTACHMENT_LIMITS } from "./attachments";

const logger = createLogger('chat-attachment-limits');

/** Sets the text attachment limits for Ask. Owners only. `null` restores the defaults. */
export const setChatAttachmentLimits = async (limits: AttachmentLimits | null): Promise<AttachmentLimits | ServiceError> => sew(() =>
    withAuth(({ org, user, role, prisma }) =>
        withMinimumOrgRole(role, OrgRole.OWNER, async () => {
            let value: AttachmentLimits | undefined;
            if (limits !== null) {
                const parsed = attachmentLimitsSchema.safeParse(limits);
                if (!parsed.success) {
                    return requestBodySchemaValidationError(parsed.error);
                }
                value = parsed.data;
            }

            const { chatAttachmentLimits: _previous, ...rest } = getOrgMetadata(org) ?? {};
            await prisma.org.update({
                where: { id: org.id },
                data: {
                    metadata: value ? { ...rest, chatAttachmentLimits: value } : rest,
                },
            });

            logger.info(`User ${user.id} set the chat attachment limits to ${value ? JSON.stringify(value) : 'the defaults'}.`);
            return value ?? DEFAULT_ATTACHMENT_LIMITS;
        })
    )
);
