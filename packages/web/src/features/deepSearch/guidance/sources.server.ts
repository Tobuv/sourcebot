import 'server-only';
import type { PrismaClient } from "@sourcebot/db";
import { createLogger, getRepoPath } from "@sourcebot/shared";
import simpleGit, { type SimpleGit } from "simple-git";
import {
    AGENTS_MD_FILE,
    formatSource,
    isSourceRefValid,
    joinSourcePath,
    MAX_SOURCE_FILE_BYTES,
    MAX_SOURCE_SKILLS,
    normalizeSourcePath,
    parseSourceFiles,
    selectSkillFiles,
    SKILL_DIRECTORIES,
    type GuidanceSource,
    type ParsedSource,
    type SourceProblem,
} from "./sources";

const logger = createLogger('deepsearch-guidance-source');

export type LoadedSource = ParsedSource & {
    source: GuidanceSource;
    /** The commit that was read. */
    revision?: string;
    /** Why nothing could be read (e.g. an unknown repository or branch). */
    error?: string;
};

/** Skill files read from one source (the ones after them are reported, not read). */
const MAX_SKILL_FILES_READ = MAX_SOURCE_SKILLS * 2;

// Parsed sources by repository, commit and directory: a commit never changes,
// so entries stay valid; the oldest are dropped past the limit.
const CACHE_SIZE = 100;
const cache = new Map<string, ParsedSource>();

const remember = (key: string, value: ParsedSource) => {
    cache.delete(key);
    cache.set(key, value);
    if (cache.size > CACHE_SIZE) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) {
            cache.delete(oldest);
        }
    }
};

/**
 * Reads the guidance (`AGENTS.md`) and skills of a source with the caller's
 * Prisma client: with a user-scoped client, repositories the user cannot
 * see are not found, so their guidance does not apply to the user.
 */
export const loadGuidanceSource = async (
    source: GuidanceSource,
    { prisma, orgId }: { prisma: PrismaClient, orgId: number },
): Promise<LoadedSource> => {
    const failed = (error: string): LoadedSource => ({ source, skills: [], problems: [], error });

    const directory = normalizeSourcePath(source.path);
    if (directory === undefined) {
        return failed(`"${source.path}" is not a directory of the repository.`);
    }
    if (source.ref && !isSourceRefValid(source.ref)) {
        return failed(`"${source.ref}" is not a valid branch, tag or commit.`);
    }

    const repo = await prisma.repo.findFirst({ where: { name: source.repo, orgId } });
    if (!repo) {
        return failed(`The repository "${source.repo}" was not found, or you do not have access to it.`);
    }

    const git = simpleGit().cwd(getRepoPath(repo).path);
    const ref = source.ref ?? repo.defaultBranch ?? 'HEAD';
    const revision = await git.raw(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
        .then((output) => output.trim())
        .catch(() => '');
    if (!revision) {
        return failed(`"${ref}" was not found in ${source.repo} (it may not be indexed yet).`);
    }

    const key = `${repo.id}:${revision}:${directory}`;
    const cached = cache.get(key);
    if (cached) {
        return { ...cached, source, revision };
    }

    try {
        const parsed = await readSource(git, revision, directory);
        remember(key, parsed);
        return { ...parsed, source, revision };
    } catch (error) {
        logger.warn(`Failed to read the guidance source ${formatSource(source)}`, error);
        return failed(`Failed to read ${formatSource(source)}.`);
    }
};

const readSource = async (git: SimpleGit, revision: string, directory: string): Promise<ParsedSource> => {
    const agentsPath = joinSourcePath(directory, AGENTS_MD_FILE);
    // `-l` lists the size of each file (to skip large ones), `-z` lists paths
    // without quoting (e.g. non-ASCII names).
    const listing = await git.raw([
        'ls-tree', '-r', '-l', '-z', '--full-tree', revision, '--',
        agentsPath,
        ...SKILL_DIRECTORIES.map((skillDirectory) => joinSourcePath(directory, skillDirectory)),
    ]);
    const sizes = new Map<string, number>();
    for (const entry of listing.split('\0')) {
        const tab = entry.indexOf('\t');
        if (tab < 0) {
            continue;
        }
        const [, type, , size] = entry.slice(0, tab).trim().split(/\s+/);
        if (type === 'blob') {
            sizes.set(entry.slice(tab + 1), Number(size));
        }
    }

    const problems: SourceProblem[] = [];
    const read = async (path: string) => {
        if ((sizes.get(path) ?? 0) > MAX_SOURCE_FILE_BYTES) {
            problems.push({ path, message: `Not read: the file is larger than ${MAX_SOURCE_FILE_BYTES / 1024} KB.` });
            return undefined;
        }
        return git.raw(['show', `${revision}:${path}`]);
    };

    const agentsContent = sizes.has(agentsPath) ? await read(agentsPath) : undefined;
    const skillFiles = selectSkillFiles(directory, [...sizes.keys()]);
    if (skillFiles.length > MAX_SKILL_FILES_READ) {
        problems.push({ message: `Only the first ${MAX_SKILL_FILES_READ} of ${skillFiles.length} skill files were read.` });
    }
    const contents = await Promise.all(skillFiles.slice(0, MAX_SKILL_FILES_READ).map(async (file) => {
        const content = await read(file.path);
        return content === undefined ? undefined : { ...file, content };
    }));

    const parsed = parseSourceFiles({
        ...(agentsContent !== undefined ? { agentsMd: { path: agentsPath, content: agentsContent } } : {}),
        skillFiles: contents.filter((file) => file !== undefined),
    });
    return { ...parsed, problems: [...problems, ...parsed.problems] };
};
