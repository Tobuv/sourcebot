import 'server-only';
import type { DeepSearchGuidance } from "@sourcebot/db";
import { createLogger, env, loadConfig } from "@sourcebot/shared";
import { __unsafePrisma } from "@/prisma";
import type { GuidanceSource } from "./sources";

const logger = createLogger('deepsearch-guidance');

/**
 * The global guidance from the config file: the text (`deepSearch.guidance`)
 * and the repository to load guidance and skills from (`deepSearch.source`).
 */
export const getGlobalGuidanceConfig = async (): Promise<{ guidance?: string, source?: GuidanceSource }> => {
    if (!env.CONFIG_PATH) {
        return {};
    }
    try {
        const config = await loadConfig(env.CONFIG_PATH);
        const guidance = config.deepSearch?.guidance?.trim();
        const source = config.deepSearch?.source;
        return {
            ...(guidance ? { guidance } : {}),
            ...(source?.repo.trim() ? { source } : {}),
        };
    } catch (error) {
        logger.error('Failed to load the Deep Search guidance from the config file', error);
        return {};
    }
};

/** The global guidance text from the config file (`deepSearch.guidance`), if any. */
export const getGlobalGuidance = async (): Promise<string | undefined> => (await getGlobalGuidanceConfig()).guidance;

/** The repository a stored guidance loads guidance and skills from, if any. */
export const getStoredSource = (row: Pick<DeepSearchGuidance, 'sourceRepo' | 'sourcePath' | 'sourceRef'> | undefined): GuidanceSource | undefined =>
    row?.sourceRepo
        ? {
            repo: row.sourceRepo,
            ...(row.sourcePath ? { path: row.sourcePath } : {}),
            ...(row.sourceRef ? { ref: row.sourceRef } : {}),
        }
        : undefined;

/** The workspace guidance and the user's personal guidance stored in the database. */
export const getStoredGuidance = async (orgId: number, userId: string) => {
    const rows = await __unsafePrisma.deepSearchGuidance.findMany({
        where: {
            orgId,
            OR: [{ scope: 'WORKSPACE' }, { scope: 'USER', userId }],
        },
        orderBy: { updatedAt: 'desc' },
    });
    return {
        workspace: rows.find((row) => row.scope === 'WORKSPACE'),
        user: rows.find((row) => row.scope === 'USER'),
    };
};
