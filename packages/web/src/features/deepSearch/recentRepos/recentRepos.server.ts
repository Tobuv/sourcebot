import 'server-only';
import { createLogger, getRepoPath } from "@sourcebot/shared";
import { simpleGit } from "simple-git";
import type { Repo } from "@sourcebot/db";

const logger = createLogger('deepsearch-recent-repos');

export const RECENT_REPOS_LIMIT = 20;
/** How many of the latest commits of each repository are checked; bounds the cost of large repositories. */
export const COMMITS_CHECKED_PER_REPO = 1_000;
/** Instances with more repositories only check this many, most recently indexed first. */
export const MAX_REPOS_CHECKED = 1_000;
const CONCURRENCY = 8;
const CACHE_TTL_MS = 15 * 60 * 1000;

export type RecentRepo = {
    name: string;
    /** ISO date of the user's latest commit in the repository. */
    lastCommitAt: string;
};

/** Returns the date of the author's latest commit in the repository, if any. */
export type LastCommitLookup = (repo: Repo, authorEmail: string) => Promise<string | undefined>;

export const gitLastCommitLookup: LastCommitLookup = async (repo, authorEmail) => {
    const { path } = getRepoPath(repo);
    const output = await simpleGit().cwd(path).raw([
        'log',
        `--max-count=${COMMITS_CHECKED_PER_REPO}`,
        '--format=%ae%x09%cI',
        'HEAD',
    ]);
    return findAuthorCommitDate(output, authorEmail);
};

/** Returns the date of the first (latest) line of `git log --format=%ae%x09%cI` output written by the author. */
export const findAuthorCommitDate = (gitLogOutput: string, authorEmail: string): string | undefined => {
    const email = authorEmail.trim().toLowerCase();
    for (const line of gitLogOutput.split('\n')) {
        const [author, date] = line.split('\t');
        if (author?.trim().toLowerCase() === email && date) {
            return date.trim();
        }
    }
    return undefined;
};

const mapWithConcurrency = async <T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> => {
    const results: R[] = new Array(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const index = next++;
            results[index] = await fn(items[index]);
        }
    });
    await Promise.all(workers);
    return results;
};

/**
 * Finds the repositories the author recently committed to, most recent first.
 * Repositories that cannot be read (e.g. not cloned yet) are skipped.
 */
export const findRecentlyCommittedRepos = async (
    repos: Repo[],
    authorEmail: string,
    lookup: LastCommitLookup = gitLastCommitLookup,
): Promise<RecentRepo[]> => {
    const results = await mapWithConcurrency(repos.slice(0, MAX_REPOS_CHECKED), CONCURRENCY, async (repo) => {
        try {
            const lastCommitAt = await lookup(repo, authorEmail);
            return lastCommitAt ? { name: repo.name, lastCommitAt } : undefined;
        } catch (error) {
            logger.debug(`Skipping ${repo.name}: ${error instanceof Error ? error.message : String(error)}`);
            return undefined;
        }
    });
    return results
        .filter((repo): repo is RecentRepo => !!repo)
        .sort((a, b) => Date.parse(b.lastCommitAt) - Date.parse(a.lastCommitAt))
        .slice(0, RECENT_REPOS_LIMIT);
};

const cache = new Map<string, { expiresAt: number, value: Promise<RecentRepo[]> }>();

/**
 * Cached per user: checking every repository runs one `git log` each. The
 * cache key includes the visible repositories, so permission changes apply
 * immediately.
 */
export const getCachedRecentlyCommittedRepos = (
    cacheKey: string,
    repos: Repo[],
    authorEmail: string,
    now = Date.now(),
): Promise<RecentRepo[]> => {
    const key = `${cacheKey}:${authorEmail.toLowerCase()}:${repos.map((repo) => repo.id).join(',')}`;
    const cached = cache.get(key);
    if (cached && cached.expiresAt > now) {
        return cached.value;
    }
    for (const [existingKey, entry] of cache) {
        if (entry.expiresAt <= now || existingKey.startsWith(`${cacheKey}:`)) {
            cache.delete(existingKey);
        }
    }
    const value = findRecentlyCommittedRepos(repos, authorEmail);
    cache.set(key, { expiresAt: now + CACHE_TTL_MS, value });
    value.catch(() => cache.delete(key));
    return value;
};
