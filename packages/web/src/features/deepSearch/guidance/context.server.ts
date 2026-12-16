import 'server-only';
import type { ChatSkill, PrismaClient } from "@sourcebot/db";
import type { GuidanceLayer } from "../runtime/promptBuilder";
import { BUILTIN_SKILLS } from "../skills/builtin";
import { mergeSkills, type CatalogSkill } from "../skills/catalog";
import { getGlobalGuidanceConfig, getStoredGuidance, getStoredSource } from "./guidance.server";
import { formatSource, type GuidanceLevel, type GuidanceSource, type SourceStatus } from "./sources";

export type { SourceStatus } from "./sources";
import { loadGuidanceSource, type LoadedSource } from "./sources.server";

export type AgentContext = {
    /** The guidance layers, from the lowest to the highest precedence (empty ones dropped). */
    guidance: GuidanceLayer[];
    /** The skills that apply, by name. */
    skills: CatalogSkill[];
    /** Skills replaced by a skill with the same name from a higher level. */
    shadowed: CatalogSkill[];
    sources: SourceStatus[];
};

const toStatus = (level: GuidanceLevel, loaded: LoadedSource): SourceStatus => ({
    level,
    source: loaded.source,
    ...(loaded.revision ? { revision: loaded.revision } : {}),
    ...(loaded.error ? { error: loaded.error } : {}),
    ...(loaded.agentsMd ? { agentsMd: { path: loaded.agentsMd.path, chars: loaded.agentsMd.content.length, truncated: loaded.agentsMd.truncated } } : {}),
    skills: loaded.skills.map(({ name, path }) => ({ name, path })),
    problems: loaded.problems,
});

const toRepoSkills = (level: GuidanceLevel, loaded: LoadedSource | undefined): CatalogSkill[] =>
    (loaded?.skills ?? []).map((skill) => ({
        id: `repo:${level}:${skill.name}`,
        name: skill.name,
        description: skill.description,
        instructions: skill.instructions,
        autoInvoke: true,
        origin: 'repo',
        level,
        source: { repo: loaded!.source.repo, path: skill.path, ...(loaded!.source.ref ? { ref: loaded!.source.ref } : {}) },
    }));

const toStoredSkill = (skill: ChatSkill): CatalogSkill => ({
    id: skill.id,
    name: skill.name,
    description: skill.description,
    instructions: skill.instructions,
    autoInvoke: skill.autoInvoke,
    origin: 'stored',
    level: skill.scope === 'WORKSPACE' ? 'workspace' : 'user',
});

/** The text of a guidance layer: the stored text, then the source's AGENTS.md. */
const toLayerContent = (text: string | undefined, loaded: LoadedSource | undefined) => [
    text?.trim(),
    loaded?.agentsMd ? `(From ${loaded.agentsMd.path} in ${formatSource(loaded.source)})\n${loaded.agentsMd.content}` : undefined,
].filter((part) => part).join('\n\n');

/**
 * Loads the guidance and skills of a user's Deep Searches: global (config
 * file), workspace and personal guidance with their repositories, the
 * built-in skills and the stored skills.
 *
 * `prisma` must be scoped to the user: guidance repositories the user cannot
 * see are skipped (and reported in `sources`).
 */
export const loadAgentContext = async ({ prisma, orgId, userId }: {
    prisma: PrismaClient;
    orgId: number;
    userId: string;
}): Promise<AgentContext> => {
    const [global, stored, storedSkills] = await Promise.all([
        getGlobalGuidanceConfig(),
        getStoredGuidance(orgId, userId),
        prisma.chatSkill.findMany({
            where: { orgId, OR: [{ scope: 'WORKSPACE' }, { scope: 'PERSONAL', createdById: userId }] },
            orderBy: { name: 'asc' },
        }),
    ]);

    const levels: { level: GuidanceLevel, text?: string, source?: GuidanceSource }[] = [
        { level: 'global', text: global.guidance, source: global.source },
        { level: 'workspace', text: stored.workspace?.content, source: getStoredSource(stored.workspace) },
        { level: 'user', text: stored.user?.content, source: getStoredSource(stored.user) },
    ];
    const loaded = await Promise.all(levels.map(({ source }) => source
        ? loadGuidanceSource(source, { prisma, orgId }).catch((): LoadedSource => ({ source, skills: [], problems: [], error: `Failed to read ${formatSource(source)}.` }))
        : undefined));
    const [globalSource, workspaceSource, userSource] = loaded;

    const guidance = levels
        .map(({ level, text }, index): GuidanceLayer => ({ scope: level, content: toLayerContent(text, loaded[index]) }))
        .filter((layer) => layer.content.length > 0);

    const merged = mergeSkills([
        BUILTIN_SKILLS,
        toRepoSkills('global', globalSource),
        toRepoSkills('workspace', workspaceSource),
        storedSkills.filter((skill) => skill.scope === 'WORKSPACE').map(toStoredSkill),
        toRepoSkills('user', userSource),
        storedSkills.filter((skill) => skill.scope === 'PERSONAL').map(toStoredSkill),
    ]);

    return {
        guidance,
        ...merged,
        sources: levels.flatMap(({ level }, index) => {
            const source = loaded[index];
            return source ? [toStatus(level, source)] : [];
        }),
    };
};
