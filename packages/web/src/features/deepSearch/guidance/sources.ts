import { z } from "zod";
import {
    parseSkillMarkdown,
    SKILL_DESCRIPTION_MAX_LENGTH,
    SKILL_INSTRUCTIONS_MAX_LENGTH,
} from "@/features/skills/skillUtils";

/**
 * Guidance and skills loaded from a repository (like Sourcegraph's guidance
 * repositories): `AGENTS.md` in the source directory is added to the
 * guidance of its level, and every `skills/<name>/SKILL.md` or
 * `.agents/skills/<name>/SKILL.md` becomes a skill.
 *
 * This module only parses: reading the files is in `sources.server.ts`.
 */

/** Characters of an `AGENTS.md` file added to the guidance (the rest is cut). */
export const AGENTS_MD_MAX_CHARS = 20_000;
/** Skills loaded from one source. */
export const MAX_SOURCE_SKILLS = 30;
/** Files larger than this are not read. */
export const MAX_SOURCE_FILE_BYTES = 256 * 1024;

export const AGENTS_MD_FILE = 'AGENTS.md';
export const SKILL_DIRECTORIES = ['skills', '.agents/skills'] as const;
const SKILL_FILE = 'SKILL.md';

/** The guidance levels, from the lowest to the highest precedence. */
export const GUIDANCE_LEVELS = ['global', 'workspace', 'user'] as const;
export type GuidanceLevel = typeof GUIDANCE_LEVELS[number];

export const guidanceSourceSchema = z.object({
    repo: z.string().trim().min(1, 'Choose a repository.').max(500),
    path: z.string().trim().max(500).optional(),
    ref: z.string().trim().max(250).optional(),
});
export type GuidanceSource = z.infer<typeof guidanceSourceSchema>;

/**
 * Normalizes the directory of a source to a path relative to the repository
 * root without leading or trailing slashes ('' for the root). Returns
 * undefined for paths that leave the repository.
 */
export const normalizeSourcePath = (path: string | undefined): string | undefined => {
    const segments = (path ?? '').split('/').map((segment) => segment.trim()).filter((segment) => segment.length > 0 && segment !== '.');
    if (segments.some((segment) => segment === '..' || segment.includes('\0'))) {
        return undefined;
    }
    return segments.join('/');
};

/** Whether a branch, tag or commit name is safe to pass to git. */
export const isSourceRefValid = (ref: string) => ref.length > 0 && !ref.startsWith('-') && !/[\s\0~^:?*[\\]/.test(ref.replace(/\^\{commit\}$/, ''));

/** Joins a source directory and a path in it. */
export const joinSourcePath = (directory: string, path: string) => directory ? `${directory}/${path}` : path;

/** Formats a source for people, e.g. "github.com/acme/guidance/deepsearch@main". */
export const formatSource = (source: GuidanceSource) => {
    const directory = normalizeSourcePath(source.path);
    return `${source.repo}${directory ? `/${directory}` : ''}${source.ref ? `@${source.ref}` : ''}`;
};

export type SkillFile = {
    /** The path of the SKILL.md file in the repository. */
    path: string;
    /** The name of the skill's folder, used when the frontmatter has no name. */
    folder: string;
};

/**
 * Picks the skill files of a source directory from the paths of the files
 * under its skill directories: `<dir>/skills/<name>/SKILL.md` and
 * `<dir>/.agents/skills/<name>/SKILL.md` (one folder per skill, so files in
 * deeper folders, e.g. a skill's own resources, are ignored).
 */
export const selectSkillFiles = (directory: string, paths: string[]): SkillFile[] => {
    const files: SkillFile[] = [];
    for (const skillDirectory of SKILL_DIRECTORIES) {
        const prefix = `${joinSourcePath(directory, skillDirectory)}/`;
        for (const path of paths) {
            if (!path.startsWith(prefix)) {
                continue;
            }
            const [folder, file, ...rest] = path.slice(prefix.length).split('/');
            if (folder && file === SKILL_FILE && rest.length === 0) {
                files.push({ path, folder });
            }
        }
    }
    // By code point, not by locale: the same order everywhere.
    return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
};

export type SourceSkill = {
    name: string;
    description: string;
    instructions: string;
    /** The path of the SKILL.md file in the repository. */
    path: string;
};

export type SourceProblem = {
    /** The file the problem is about, if any. */
    path?: string;
    message: string;
};

export type ParsedSource = {
    agentsMd?: {
        path: string;
        content: string;
        /** Whether the file was cut to AGENTS_MD_MAX_CHARS. */
        truncated: boolean;
    };
    skills: SourceSkill[];
    /** Files that could not be used. */
    problems: SourceProblem[];
};

/**
 * Parses the files read from a source: the `AGENTS.md` file (if any) and
 * the SKILL.md files, in the order of `selectSkillFiles`.
 */
export const parseSourceFiles = ({ agentsMd, skillFiles }: {
    agentsMd?: { path: string, content: string };
    skillFiles: (SkillFile & { content: string })[];
}): ParsedSource => {
    const problems: SourceProblem[] = [];
    const skills: SourceSkill[] = [];

    const agentsContent = agentsMd?.content.trim();
    const parsedAgentsMd = agentsMd && agentsContent
        ? {
            path: agentsMd.path,
            content: agentsContent.slice(0, AGENTS_MD_MAX_CHARS),
            truncated: agentsContent.length > AGENTS_MD_MAX_CHARS,
        }
        : undefined;
    if (parsedAgentsMd?.truncated) {
        problems.push({ path: parsedAgentsMd.path, message: `Only the first ${AGENTS_MD_MAX_CHARS} characters are used.` });
    }

    for (const file of skillFiles) {
        if (skills.length >= MAX_SOURCE_SKILLS) {
            problems.push({ path: file.path, message: `Not loaded: a source has at most ${MAX_SOURCE_SKILLS} skills.` });
            continue;
        }
        const parsed = parseSkillMarkdown(file.content, file.folder);
        if ('error' in parsed) {
            problems.push({ path: file.path, message: parsed.error });
            continue;
        }
        if (!parsed.instructions) {
            problems.push({ path: file.path, message: 'The skill has no instructions after the frontmatter.' });
            continue;
        }
        if (parsed.instructions.length > SKILL_INSTRUCTIONS_MAX_LENGTH) {
            problems.push({ path: file.path, message: `The instructions are longer than ${SKILL_INSTRUCTIONS_MAX_LENGTH / 1024} KB.` });
            continue;
        }
        const duplicate = skills.find((skill) => skill.name === parsed.name);
        if (duplicate) {
            problems.push({ path: file.path, message: `Not loaded: ${duplicate.path} already defines the skill "${parsed.name}".` });
            continue;
        }
        skills.push({
            name: parsed.name,
            description: parsed.description.slice(0, SKILL_DESCRIPTION_MAX_LENGTH),
            instructions: parsed.instructions,
            path: file.path,
        });
    }

    return { ...(parsedAgentsMd ? { agentsMd: parsedAgentsMd } : {}), skills, problems };
};

/** What was loaded from the guidance repository of a level (shown in the settings). */
export type SourceStatus = {
    level: GuidanceLevel;
    source: GuidanceSource;
    /** The commit that was read. */
    revision?: string;
    /** Why nothing could be read. */
    error?: string;
    agentsMd?: { path: string, chars: number, truncated: boolean };
    skills: { name: string, path: string }[];
    problems: SourceProblem[];
};
