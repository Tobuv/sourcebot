/** File types analyses can export, by extension. All are text formats. */
export const ARTIFACT_TYPES: Record<string, string> = {
    csv: 'text/csv',
    tsv: 'text/tab-separated-values',
    json: 'application/json',
    svg: 'image/svg+xml',
    txt: 'text/plain',
    md: 'text/markdown',
};

export const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;
export const MAX_ARTIFACTS_PER_QUESTION = 20;
const MAX_NAME_LENGTH = 100;

export type ArtifactInfo = {
    id: string;
    name: string;
    mimeType: string;
    size: number;
};

/**
 * Validates an artifact file name: a plain file name (no directories) with
 * one of the supported extensions. Returns the name and its MIME type, or an
 * error message.
 */
export const parseArtifactName = (raw: string): { name: string, mimeType: string } | { error: string } => {
    const name = raw.trim();
    if (!name || name.length > MAX_NAME_LENGTH) {
        return { error: `The file name must be 1 to ${MAX_NAME_LENGTH} characters long.` };
    }
    if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(name) || name.includes('..')) {
        return { error: `Invalid file name "${name}": use letters, digits, spaces, ".", "_" and "-" only (no directories).` };
    }
    const extension = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
    const mimeType = ARTIFACT_TYPES[extension];
    if (!mimeType) {
        return { error: `Unsupported file type "${extension || name}". Supported: ${Object.keys(ARTIFACT_TYPES).map((ext) => `.${ext}`).join(', ')}.` };
    }
    return { name, mimeType };
};

/** URL path of an artifact download; viewers of shared conversations pass the share token. */
export const getArtifactPath = (id: string, shareToken?: string) =>
    `/api/v1/deepsearch/artifacts/${id}${shareToken ? `?shareToken=${encodeURIComponent(shareToken)}` : ''}`;
