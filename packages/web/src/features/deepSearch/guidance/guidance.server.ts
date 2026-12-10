import 'server-only';
import { createLogger, env, loadConfig } from "@sourcebot/shared";
import { __unsafePrisma } from "@/prisma";
import type { GuidanceLayer } from "../runtime/promptBuilder";

const logger = createLogger('deepsearch-guidance');

/** The global guidance from the config file (`deepSearch.guidance`), if any. */
export const getGlobalGuidance = async (): Promise<string | undefined> => {
    if (!env.CONFIG_PATH) {
        return undefined;
    }
    try {
        const config = await loadConfig(env.CONFIG_PATH);
        const guidance = config.deepSearch?.guidance?.trim();
        return guidance ? guidance : undefined;
    } catch (error) {
        logger.error('Failed to load the Deep Search guidance from the config file', error);
        return undefined;
    }
};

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

/**
 * The guidance layers injected into the agent's system prompt, from the
 * lowest to the highest precedence: global, workspace, personal.
 */
export const loadGuidanceLayers = async (orgId: number, userId: string): Promise<GuidanceLayer[]> => {
    const [global, { workspace, user }] = await Promise.all([
        getGlobalGuidance(),
        getStoredGuidance(orgId, userId),
    ]);
    const layers: GuidanceLayer[] = [
        { scope: 'global', content: global ?? '' },
        { scope: 'workspace', content: workspace?.content ?? '' },
        { scope: 'user', content: user?.content ?? '' },
    ];
    return layers.filter((layer) => layer.content.trim().length > 0);
};
