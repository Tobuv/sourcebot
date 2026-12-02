'use client';

import { getAttachmentLimits } from "@/app/api/(client)/client";
import { isServiceError } from "@/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { AttachmentLimits, DEFAULT_ATTACHMENT_LIMITS, resolveAttachmentLimits } from "./attachments";

/**
 * The text attachment limits configured by an owner (Settings → Ask). Uses the
 * defaults until loaded; the server validates again when the message is sent.
 */
export const useAttachmentLimits = (): AttachmentLimits => {
    const { data } = useQuery({
        queryKey: ['chat-attachment-limits'],
        queryFn: async () => {
            const result = await getAttachmentLimits();
            if (isServiceError(result)) {
                throw new Error(result.message);
            }
            return resolveAttachmentLimits(result);
        },
        staleTime: 5 * 60 * 1000,
        retry: false,
    });
    return data ?? DEFAULT_ATTACHMENT_LIMITS;
}
