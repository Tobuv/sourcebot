import { SKILL_NAME_REGEX } from "@/features/skills/skillUtils";
import type { GuidanceLevel } from "../guidance/sources";

/**
 * The skills of a Deep Search run come from several places. From the lowest
 * to the highest precedence:
 *
 *   built-in < global repository < workspace repository < workspace skills
 *            < personal repository < personal skills
 *
 * A skill replaces the skills with the same name before it (e.g. a workspace
 * owner customizes a built-in skill by saving a workspace skill with its name).
 */

export type SkillOrigin =
    /** Shipped with Sourcebot. */
    | 'builtin'
    /** Loaded from a guidance repository. */
    | 'repo'
    /** Saved in the settings (workspace or personal skills). */
    | 'stored';

export type CatalogSkill = {
    /** Unique among the catalog: the id of a stored skill, or `builtin:<name>` / `repo:<level>:<name>`. */
    id: string;
    name: string;
    description: string;
    instructions: string;
    /** Whether the agent can load the skill by itself (otherwise only `/name` invokes it). */
    autoInvoke: boolean;
    origin: SkillOrigin;
    /** The level of a stored or repository skill. */
    level?: GuidanceLevel;
    /** Where a repository skill comes from. */
    source?: { repo: string, path: string, ref?: string };
};

/**
 * Merges skill layers given from the lowest to the highest precedence.
 * Returns the skills that apply, by name, and the ones replaced by a skill
 * with the same name.
 */
export const mergeSkills = (layers: CatalogSkill[][]): { skills: CatalogSkill[], shadowed: CatalogSkill[] } => {
    const byName = new Map<string, CatalogSkill>();
    const shadowed: CatalogSkill[] = [];
    for (const layer of layers) {
        for (const skill of layer) {
            const previous = byName.get(skill.name);
            if (previous) {
                shadowed.push(previous);
            }
            byName.set(skill.name, skill);
        }
    }
    return {
        skills: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
        shadowed,
    };
};

// A `/name` token: at the start of the text or after a space or an opening
// bracket, and followed by the end, a space or punctuation (so `/usr/bin`
// and URLs are not skills).
const INVOCATION_REGEX = /(?:^|[\s(（「“"'])\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=$|[\s,.;:!?)，。；：！？）」”"'])/g;

/**
 * The skills the user invoked with `/name` in their question, in the order
 * they appear (each once). Words that name no skill are just text.
 */
export const findInvokedSkills = <T extends { name: string }>(text: string, skills: T[]): T[] => {
    const invoked: T[] = [];
    for (const match of text.matchAll(INVOCATION_REGEX)) {
        const name = match[1];
        if (!SKILL_NAME_REGEX.test(name) || invoked.some((skill) => skill.name === name)) {
            continue;
        }
        const skill = skills.find((skill) => skill.name === name);
        if (skill) {
            invoked.push(skill);
        }
    }
    return invoked;
};
