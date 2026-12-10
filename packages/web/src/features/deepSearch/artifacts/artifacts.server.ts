import 'server-only';
import { randomUUID } from "crypto";
import { createLogger } from "@sourcebot/shared";
import type { DeepSearchArtifact } from "@sourcebot/db";
import { __unsafePrisma } from "@/prisma";
import { getArtifactStorage } from "./storage.server";
import { ArtifactInfo, MAX_ARTIFACT_BYTES, MAX_ARTIFACTS_PER_QUESTION, parseArtifactName } from "./types";

const logger = createLogger('deepsearch-artifacts');

const toInfo = (artifact: DeepSearchArtifact): ArtifactInfo => ({
    id: artifact.id,
    name: artifact.name,
    mimeType: artifact.mimeType,
    size: artifact.size,
});

/**
 * Saves a file exported by an analysis of the question. Writing a name that
 * already exists for the question replaces that file.
 * Callers must have checked that the question belongs to the current run.
 */
export const saveArtifact = async ({ questionId, name: rawName, content }: { questionId: string, name: string, content: string }): Promise<ArtifactInfo> => {
    const parsed = parseArtifactName(rawName);
    if ('error' in parsed) {
        throw new Error(parsed.error);
    }
    const data = Buffer.from(content, 'utf8');
    if (data.length > MAX_ARTIFACT_BYTES) {
        throw new Error(`"${parsed.name}" is ${data.length} bytes; files can be at most ${MAX_ARTIFACT_BYTES} bytes.`);
    }

    const existing = await __unsafePrisma.deepSearchArtifact.findFirst({ where: { questionId, name: parsed.name } });
    if (!existing) {
        const count = await __unsafePrisma.deepSearchArtifact.count({ where: { questionId } });
        if (count >= MAX_ARTIFACTS_PER_QUESTION) {
            throw new Error(`An answer can export at most ${MAX_ARTIFACTS_PER_QUESTION} files. Overwrite an existing file or combine files.`);
        }
    }

    const storageKey = `${questionId}/${randomUUID()}`;
    const storage = getArtifactStorage();
    await storage.put(storageKey, data);

    try {
        const artifact = existing
            ? await __unsafePrisma.deepSearchArtifact.update({
                where: { id: existing.id },
                data: { mimeType: parsed.mimeType, size: data.length, storageKey },
            })
            : await __unsafePrisma.deepSearchArtifact.create({
                data: { questionId, name: parsed.name, mimeType: parsed.mimeType, size: data.length, storageKey },
            });
        if (existing) {
            await deleteArtifactFiles([existing.storageKey]);
        }
        return toInfo(artifact);
    } catch (error) {
        await deleteArtifactFiles([storageKey]);
        throw error;
    }
};

export const readArtifactContent = async (artifact: Pick<DeepSearchArtifact, 'storageKey'>): Promise<string> =>
    (await getArtifactStorage().get(artifact.storageKey)).toString('utf8');

/**
 * Finds an artifact of the conversation by id or file name (the latest one
 * with that name).
 */
export const findConversationArtifact = (conversationId: string, ref: string) =>
    __unsafePrisma.deepSearchArtifact.findFirst({
        where: {
            question: { conversationId },
            OR: [{ id: ref }, { name: ref.trim() }],
        },
        orderBy: { createdAt: 'desc' },
    });

export const listConversationArtifacts = async (conversationId: string): Promise<ArtifactInfo[]> =>
    (await __unsafePrisma.deepSearchArtifact.findMany({
        where: { question: { conversationId } },
        orderBy: { createdAt: 'asc' },
    })).map(toInfo);

/** Deletes stored files; failures are logged, not thrown. */
export const deleteArtifactFiles = async (storageKeys: string[]) => {
    const storage = getArtifactStorage();
    await Promise.all(storageKeys.map((key) => storage.delete(key).catch((error) => {
        logger.warn(`Failed to delete artifact file ${key}`, error);
    })));
};
