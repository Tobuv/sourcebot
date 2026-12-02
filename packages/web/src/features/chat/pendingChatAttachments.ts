'use client';

import type { TextAttachment } from "./attachments";
import type { ImageAttachment } from "./imageAttachments";

/**
 * In-memory handoff of the attachments of the first message of a new chat.
 *
 * The rest of the first message is passed to the chat page through sessionStorage,
 * whose ~5MB quota attachments could exceed (and writes fail silently). Navigation
 * to the chat page is client-side, so a module-level variable survives it.
 */
type PendingAttachments = {
    attachments: TextAttachment[];
    images: ImageAttachment[];
};

let pending: { chatId: string } & PendingAttachments | undefined;

export const setPendingChatAttachments = (chatId: string, { attachments, images }: PendingAttachments) => {
    pending = attachments.length > 0 || images.length > 0 ? { chatId, attachments, images } : undefined;
}

/** Returns (and clears) the pending attachments for the given chat. */
export const takePendingChatAttachments = (chatId: string): PendingAttachments => {
    if (!pending || pending.chatId !== chatId) {
        return { attachments: [], images: [] };
    }
    const { attachments, images } = pending;
    pending = undefined;
    return { attachments, images };
}
