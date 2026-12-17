import 'server-only';

import { findIndexedRevision, getIndexedRevisions, isRevisionNameValid, resolveCommit } from "@/features/git/resolveRef";
import { isServiceError } from "@/lib/utils";
import { withOptionalAuth } from "@/middleware/withAuth";
import { Prisma, PrismaClient, Repo } from "@sourcebot/db";
import { env, getRepoPath } from "@sourcebot/shared";
import { existsSync } from "fs";
import micromatch from "micromatch";
import { indexedRevisionCandidates, RevisionFilter } from "../revisionFilter";
import { UnindexedSearchError } from "./gitGrep";

/** Repositories whose revision is resolved with git, per unindexed repository searched. */
const RESOLVE_FACTOR = 5;
const RESOLVE_CONCURRENCY = 8;

/**
 * How a search at revision `ref` is split between the index and git:
 * repositories where `ref` is indexed are searched in the index, the others
 * (up to a limit) with git.
 */
export type RefSearchPlan = {
    ref: string;
    /** Every repository the user can see is searched: only the index is searched. */
    allRepos: boolean;
    /** Repositories of the target list where `ref` is indexed (or is the default branch). */
    indexedRepos: string[];
    /** Restricts the index search to `ref`. */
    revisionFilter: RevisionFilter;
    /** Repositories searched with git, with the commit `ref` resolves to. */
    unindexed: { repo: Repo, commit: string }[];
    /** Repositories in which `ref` doesn't exist. */
    missingRepos: string[];
    /** Repositories not searched because of the limits (or not cloned yet). */
    notSearchedRepos: string[];
};

/**
 * The repositories a search targets: `repo` (by exact name, else names
 * containing it, like the repo: filter), else the scope. Undefined means every
 * repository the user can see. `prisma` must be scoped to the user.
 */
export const loadTargetRepos = async ({
    prisma,
    orgId,
    repo,
    scopeRepos,
}: {
    prisma: PrismaClient;
    orgId: number;
    repo?: string;
    scopeRepos?: string[];
}): Promise<Repo[] | undefined> => {
    if (repo) {
        const exact = await prisma.repo.findMany({ where: { orgId, name: repo } });
        if (exact.length > 0) {
            return exact;
        }
        const where: Prisma.RepoWhereInput = { orgId, name: { contains: repo } };
        if (scopeRepos && scopeRepos.length > 0) {
            where.AND = [{ name: { in: scopeRepos } }];
        }
        return prisma.repo.findMany({ where, orderBy: { name: 'asc' }, take: 100 });
    }
    if (scopeRepos && scopeRepos.length > 0) {
        return prisma.repo.findMany({ where: { orgId, name: { in: scopeRepos } }, orderBy: { name: 'asc' } });
    }
    return undefined;
};

/** Splits a search at `ref` over `repos` (undefined: every repository) between the index and git. */
export const planRefSearch = async ({
    repos,
    ref,
    maxUnindexedRepos = env.UNINDEXED_SEARCH_MAX_REPOS,
}: {
    repos: Repo[] | undefined;
    ref: string;
    maxUnindexedRepos?: number;
}): Promise<RefSearchPlan> => {
    const plan: RefSearchPlan = {
        ref,
        allRepos: repos === undefined,
        indexedRepos: [],
        revisionFilter: { revisions: indexedRevisionCandidates(ref), defaultBranchRepos: [] },
        unindexed: [],
        missingRepos: [],
        notSearchedRepos: [],
    };
    if (!repos) {
        return plan;
    }

    // The index first: no git needed.
    const toResolve: Repo[] = [];
    for (const repo of repos) {
        const indexedRevisions = getIndexedRevisions(repo);
        const revision = findIndexedRevision(indexedRevisions, ref);
        const isDefaultBranch =
            (repo.defaultBranch && (ref === repo.defaultBranch || ref === `refs/heads/${repo.defaultBranch}`)) ||
            (revision !== undefined && revision === indexedRevisions[0]);
        if (isDefaultBranch && repo.indexedAt) {
            plan.indexedRepos.push(repo.name);
            plan.revisionFilter.defaultBranchRepos!.push(repo.name);
        } else if (revision !== undefined) {
            plan.indexedRepos.push(repo.name);
            if (!plan.revisionFilter.revisions.includes(revision)) {
                plan.revisionFilter.revisions.push(revision);
            }
        } else if (!existsSync(getRepoPath(repo).path)) {
            plan.notSearchedRepos.push(repo.name);
        } else {
            toResolve.push(repo);
        }
    }

    // Then git, for a bounded number of repositories.
    const resolvable = toResolve.slice(0, Math.max(maxUnindexedRepos * RESOLVE_FACTOR, maxUnindexedRepos));
    plan.notSearchedRepos.push(...toResolve.slice(resolvable.length).map((repo) => repo.name));
    const commits = new Map<number, string | undefined>();
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(RESOLVE_CONCURRENCY, resolvable.length) }, async () => {
        while (next < resolvable.length) {
            const repo = resolvable[next++];
            commits.set(repo.id, await resolveCommit(repo, ref));
        }
    }));
    for (const repo of resolvable) {
        const commit = commits.get(repo.id);
        if (!commit) {
            plan.missingRepos.push(repo.name);
        } else if (plan.unindexed.length < maxUnindexedRepos) {
            plan.unindexed.push({ repo, commit });
        } else {
            plan.notSearchedRepos.push(repo.name);
        }
    }
    return plan;
};

/** Runs `fn` on `items` with at most `concurrency` at a time; results keep the order of `items`. */
export const mapWithConcurrency = async <T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> => {
    const results: R[] = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
        while (next < items.length) {
            const index = next++;
            results[index] = await fn(items[index]);
        }
    }));
    return results;
};

const listNames = (names: string[], max = 10) =>
    names.length <= max ? names.join(', ') : `${names.slice(0, max).join(', ')} and ${names.length - max} more`;

/**
 * Describes how a search at a revision was run, for the model: where the index
 * was used, where git was used, where the revision doesn't exist and what was
 * not searched.
 */
export const describeRefSearch = (plan: RefSearchPlan, {
    timedOutRepos = [],
    failedRepos = [],
}: {
    timedOutRepos?: string[];
    failedRepos?: { repo: string, error: string }[];
} = {}): string[] => {
    const lines: string[] = [];
    if (plan.allRepos) {
        lines.push(`Revision "${plan.ref}": searched in the index only (every repository where it is indexed). Repositories where it is not indexed were not searched: restrict the search to specific repositories (the \`repo\` parameter, or repo: in a query) to search them live.`);
        return lines;
    }
    const parts: string[] = [];
    if (plan.indexedRepos.length > 0) {
        parts.push(`indexed in ${plan.indexedRepos.length} ${plan.indexedRepos.length === 1 ? 'repository' : 'repositories'}`);
    }
    if (plan.unindexed.length > 0) {
        parts.push(`not indexed in ${plan.unindexed.length} ${plan.unindexed.length === 1 ? 'repository' : 'repositories'}, searched live with git (slower): ${listNames(plan.unindexed.map((target) => target.repo.name))}`);
    }
    lines.push(`Revision "${plan.ref}": ${parts.length > 0 ? parts.join('; ') : 'not found in the searched repositories'}.`);
    if (plan.missingRepos.length > 0) {
        lines.push(`"${plan.ref}" does not exist in: ${listNames(plan.missingRepos)}. Use list_branches to see the branches and tags of a repository.`);
    }
    if (plan.notSearchedRepos.length > 0) {
        lines.push(`Not searched (at most ${env.UNINDEXED_SEARCH_MAX_REPOS} repositories without the index per search): ${listNames(plan.notSearchedRepos)}. Restrict the search to fewer repositories (the \`repo\` parameter, or repo: in a query), or use fan_out.`);
    }
    if (timedOutRepos.length > 0) {
        lines.push(`The live search timed out in: ${listNames(timedOutRepos)}; their results are incomplete.`);
    }
    if (failedRepos.length > 0) {
        lines.push(`The live search failed in: ${failedRepos.slice(0, 5).map((failure) => `${failure.repo} (${failure.error})`).join(', ')}${failedRepos.length > 5 ? ', …' : ''}.`);
    }
    return lines;
};

/** Throws when `ref` can't be used as a revision (options, ranges, tree paths…). */
export const assertRevisionName = (ref: string) => {
    if (!isRevisionNameValid(ref)) {
        throw new Error(`Invalid revision "${ref}": give a branch, tag or commit name.`);
    }
};

/**
 * Plans a search at `ref` for the current user: loads the target repositories
 * (`repo`, else the scope, else every repository) and splits them between the
 * index and git. Throws when `repo` doesn't exist or doesn't have `ref`.
 */
export const planRefSearchForUser = async ({ ref, repo, scopeRepos }: { ref: string, repo?: string, scopeRepos?: string[] }): Promise<RefSearchPlan> => {
    assertRevisionName(ref);
    const result = await withOptionalAuth(async ({ prisma, org }) => {
        const repos = await loadTargetRepos({ prisma, orgId: org.id, repo, scopeRepos });
        if (repo && repos && repos.length === 0) {
            throw new Error(`Repository "${repo}" not found.`);
        }
        return planRefSearch({ repos, ref });
    });
    if (isServiceError(result)) {
        throw new Error(result.message);
    }
    if (repo && result.missingRepos.length > 0 && result.indexedRepos.length === 0 && result.unindexed.length === 0 && result.notSearchedRepos.length === 0) {
        throw new Error(`"${ref}" is not a branch, tag or commit of ${result.missingRepos.join(', ')}. Use list_branches to see the branches and tags of a repository.`);
    }
    return result;
};

export type UnindexedRunResult<T> = { repo: Repo, commit: string, result?: T, error?: string };

/**
 * Runs `fn` on the repositories of `plan` searched with git, a few at a time.
 * A failing repository is reported in its result; an invalid search
 * (UnindexedSearchError, e.g. a bad regular expression) is thrown.
 */
export const runOnUnindexedRepos = async <T>(plan: RefSearchPlan, fn: (target: { repo: Repo, commit: string, repoPath: string }) => Promise<T>): Promise<UnindexedRunResult<T>[]> => {
    return mapWithConcurrency(plan.unindexed, env.UNINDEXED_SEARCH_CONCURRENCY, async ({ repo, commit }) => {
        try {
            return { repo, commit, result: await fn({ repo, commit, repoPath: getRepoPath(repo).path }) };
        } catch (error) {
            if (error instanceof UnindexedSearchError) {
                throw error;
            }
            return { repo, commit, error: error instanceof Error ? error.message : String(error) };
        }
    });
};

/**
 * `git grep` pathspecs for a file glob such as `*.{ts,tsx}`: like the file:
 * filter, the glob may match below any directory unless it starts with `/`.
 */
export const globToPathspecs = (glob: string): string[] =>
    micromatch.braces(glob, { expand: true }).map((pattern) =>
        pattern.startsWith('/') ? `:(glob)${pattern.slice(1)}` : `:(glob)**/${pattern}`,
    );
