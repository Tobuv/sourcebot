import { z } from "zod";

/**
 * Text attachments for Ask Sourcebot.
 *
 * Users can attach text-based files (logs, configs, stack traces, code that is not
 * indexed, ...) to a chat message. Attachments are stored inline on the user
 * message as `data-attachment` parts and are sent to the model as part of that
 * message's content.
 *
 * This module is shared between the client and the server.
 */

/**
 * Attachment limits for Ask. Owners can change them in Settings → Ask; these are
 * the defaults.
 */
export type AttachmentLimits = {
    /** Text attachments: maximum size of a single file, in bytes. */
    maxFileBytes: number;
    /** Text attachments: maximum combined size per message, in bytes. */
    maxTotalBytes: number;
    /** Text attachments: maximum number per message. */
    maxFiles: number;
    /** Images: maximum size of a single (processed) image, in bytes. */
    maxImageBytes: number;
    /** Images: maximum combined size per message, in bytes. */
    maxTotalImageBytes: number;
    /** Images: maximum number per message. */
    maxImages: number;
};

export const DEFAULT_ATTACHMENT_LIMITS: AttachmentLimits = {
    maxFileBytes: 1024 * 1024,
    maxTotalBytes: 2 * 1024 * 1024,
    maxFiles: 10,
    maxImageBytes: 1.5 * 1024 * 1024,
    maxTotalImageBytes: 3 * 1024 * 1024,
    maxImages: 5,
};

/**
 * Allowed range of each limit. Attachments are sent to the model in full (and
 * re-sent with every message of the conversation), so very large limits mostly
 * produce requests the model can't handle. Most model APIs reject images over 5MB.
 */
export const ATTACHMENT_LIMIT_BOUNDS: Record<keyof AttachmentLimits, { min: number; max: number }> = {
    maxFileBytes: { min: 64 * 1024, max: 10 * 1024 * 1024 },
    maxTotalBytes: { min: 256 * 1024, max: 20 * 1024 * 1024 },
    maxFiles: { min: 1, max: 50 },
    maxImageBytes: { min: 256 * 1024, max: 5 * 1024 * 1024 },
    maxTotalImageBytes: { min: 512 * 1024, max: 20 * 1024 * 1024 },
    maxImages: { min: 1, max: 20 },
};

const bounded = (key: keyof AttachmentLimits) =>
    z.number().int().min(ATTACHMENT_LIMIT_BOUNDS[key].min).max(ATTACHMENT_LIMIT_BOUNDS[key].max);

export const attachmentLimitsSchema = z.object({
    maxFileBytes: bounded('maxFileBytes'),
    maxTotalBytes: bounded('maxTotalBytes'),
    maxFiles: bounded('maxFiles'),
    maxImageBytes: bounded('maxImageBytes'),
    maxTotalImageBytes: bounded('maxTotalImageBytes'),
    maxImages: bounded('maxImages'),
}).refine((limits) => limits.maxTotalBytes >= limits.maxFileBytes, {
    path: ['maxTotalBytes'],
    message: 'The total size of text attachments must be at least the size limit of a single file.',
}).refine((limits) => limits.maxTotalImageBytes >= limits.maxImageBytes, {
    path: ['maxTotalImageBytes'],
    message: 'The total size of images must be at least the size limit of a single image.',
});

const TEXT_KEYS = ['maxFileBytes', 'maxTotalBytes', 'maxFiles'] as const;
const IMAGE_KEYS = ['maxImageBytes', 'maxTotalImageBytes', 'maxImages'] as const;

/**
 * The stored limits, with defaults for anything missing or invalid. Text and image
 * limits are resolved independently, so settings saved before a limit existed (or
 * an invalid image limit) don't reset the others.
 */
export const resolveAttachmentLimits = (stored: unknown): AttachmentLimits => {
    const value = (typeof stored === 'object' && stored !== null ? stored : {}) as Record<string, unknown>;
    const pick = (keys: readonly (keyof AttachmentLimits)[]) => {
        const group = Object.fromEntries(keys.map((key) => [key, value[key] ?? DEFAULT_ATTACHMENT_LIMITS[key]]));
        const isValid = keys.every((key) => bounded(key).safeParse(group[key]).success);
        return isValid ? group : Object.fromEntries(keys.map((key) => [key, DEFAULT_ATTACHMENT_LIMITS[key]]));
    };
    const text = pick(TEXT_KEYS) as Pick<AttachmentLimits, typeof TEXT_KEYS[number]>;
    const images = pick(IMAGE_KEYS) as Pick<AttachmentLimits, typeof IMAGE_KEYS[number]>;
    return {
        ...(text.maxTotalBytes >= text.maxFileBytes ? text : {
            maxFileBytes: DEFAULT_ATTACHMENT_LIMITS.maxFileBytes,
            maxTotalBytes: DEFAULT_ATTACHMENT_LIMITS.maxTotalBytes,
            maxFiles: DEFAULT_ATTACHMENT_LIMITS.maxFiles,
        }),
        ...(images.maxTotalImageBytes >= images.maxImageBytes ? images : {
            maxImageBytes: DEFAULT_ATTACHMENT_LIMITS.maxImageBytes,
            maxTotalImageBytes: DEFAULT_ATTACHMENT_LIMITS.maxTotalImageBytes,
            maxImages: DEFAULT_ATTACHMENT_LIMITS.maxImages,
        }),
    };
}

/** Pastes larger than this are converted into an attachment instead of being inserted into the editor. */
export const PASTE_TO_ATTACHMENT_MIN_CHARS = 4000;
export const PASTE_TO_ATTACHMENT_MIN_LINES = 80;

export const textAttachmentSchema = z.object({
    name: z.string().min(1).max(255),
    mediaType: z.string().max(255),
    content: z.string(),
    /** Size of the content in bytes (UTF-8). */
    size: z.number().int().nonnegative(),
});
export type TextAttachment = z.infer<typeof textAttachmentSchema>;

const getByteLength = (text: string) => new TextEncoder().encode(text).length;

export const formatBytes = (bytes: number) => {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Validates a set of attachments against the per-message limits.
 * Returns an error message, or `undefined` if the attachments are valid.
 */
/**
 * User facing error messages for attachments. The defaults are English (used by
 * the API); the UI passes translated messages.
 */
export type AttachmentErrorMessages = {
    tooMany: (max: number) => string;
    fileTooLarge: (name: string, limit: string) => string;
    totalTooLarge: (limit: string) => string;
    notText: (name: string) => string;
};

export const defaultAttachmentErrorMessages: AttachmentErrorMessages = {
    tooMany: (max) => `A message can have at most ${max} attachments.`,
    fileTooLarge: (name, limit) => `"${name}" is larger than the ${limit} limit.`,
    totalTooLarge: (limit) => `Attachments exceed the ${limit} total limit per message.`,
    notText: (name) => `"${name}" is not a text file. Only text files can be attached.`,
};

export const validateAttachments = (
    attachments: TextAttachment[],
    limits: AttachmentLimits = DEFAULT_ATTACHMENT_LIMITS,
    messages: AttachmentErrorMessages = defaultAttachmentErrorMessages,
): string | undefined => {
    if (attachments.length > limits.maxFiles) {
        return messages.tooMany(limits.maxFiles);
    }

    let total = 0;
    for (const attachment of attachments) {
        const size = getByteLength(attachment.content);
        if (size > limits.maxFileBytes) {
            return messages.fileTooLarge(attachment.name, formatBytes(limits.maxFileBytes));
        }
        total += size;
    }

    if (total > limits.maxTotalBytes) {
        return messages.totalTooLarge(formatBytes(limits.maxTotalBytes));
    }

    return undefined;
}

/**
 * Returns true if the bytes look like text: no NUL bytes and valid UTF-8.
 */
export const isProbablyText = (bytes: Uint8Array) => {
    const sample = bytes.subarray(0, 8192);
    if (sample.includes(0)) {
        return false;
    }

    try {
        new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return true;
    } catch {
        return false;
    }
}

export const readFileAsTextAttachment = async (
    file: File,
    limits: AttachmentLimits = DEFAULT_ATTACHMENT_LIMITS,
    messages: AttachmentErrorMessages = defaultAttachmentErrorMessages,
): Promise<TextAttachment | { error: string }> => {
    if (file.size > limits.maxFileBytes) {
        return { error: messages.fileTooLarge(file.name, formatBytes(limits.maxFileBytes)) };
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!isProbablyText(bytes)) {
        return { error: messages.notText(file.name) };
    }

    const content = new TextDecoder('utf-8').decode(bytes);
    return {
        name: file.name,
        mediaType: file.type || 'text/plain',
        content,
        size: bytes.length,
    };
}

export const shouldConvertPasteToAttachment = (text: string) => {
    if (text.length >= PASTE_TO_ATTACHMENT_MIN_CHARS) {
        return true;
    }
    return text.split('\n').length >= PASTE_TO_ATTACHMENT_MIN_LINES;
}

export const createPastedTextAttachment = (text: string, existingAttachments: TextAttachment[]): TextAttachment => {
    const existingNames = new Set(existingAttachments.map((attachment) => attachment.name));
    let index = 1;
    while (existingNames.has(`pasted-text-${index}.txt`)) {
        index++;
    }

    return {
        name: `pasted-text-${index}.txt`,
        mediaType: 'text/plain',
        content: text,
        size: getByteLength(text),
    };
}

const escapeAttribute = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/**
 * Formats attachments for inclusion in the model prompt.
 */
export const formatAttachmentsForPrompt = (attachments: TextAttachment[]) => {
    if (attachments.length === 0) {
        return '';
    }

    const body = attachments
        .map((attachment) => `<attachment name="${escapeAttribute(attachment.name)}" media_type="${escapeAttribute(attachment.mediaType)}">\n${attachment.content}\n</attachment>`)
        .join('\n\n');

    return `<attachments>\nThe user attached the following files to this message. They are not part of the indexed repositories, so do not cite them with file references; refer to them by name instead.\n\n${body}\n</attachments>`;
}
