import 'server-only';

import { Repo } from "@sourcebot/db";
import { getRepoPath, repoMetadataSchema } from "@sourcebot/shared";
import { runGit } from "./runGit";

const REV_PARSE_TIMEOUT_MS = 10_000;

/**
 * How a revision of a repository can be searched:
 * - `default`: the default branch (indexed; searched like a search without a revision).
 * - `indexed`: a branch or tag in the search index (`revision` is its name in the index,
 *   e.g. `refs/heads/release/2.3`).
 * - `unindexed`: a branch, tag or commit that exists in the repository but is not indexed;
 *   it is searched with git (`commit` is the resolved commit).
 * - `missing`: the revision does not exist in the repository.
 */
export type ResolvedRef =
    | { kind: 'default' }
    | { kind: 'indexed', ref: string, revision: string }
    | { kind: 'unindexed', ref: string, commit: string }
    | { kind: 'missing', ref: string };

/**
 * Whether `ref` can be passed to git as a revision. Rejects options (`-x`),
 * ranges (`a..b`), tree paths (`rev:path`), reflog selectors and whitespace.
 */
export const isRevisionNameValid = (ref: string): boolean =>
    ref.length > 0 &&
    ref.length <= 256 &&
    !ref.startsWith('-') &&
    !ref.includes('..') &&
    !ref.includes(':') &&
    !ref.includes('@{') &&
    !/[\s\0\\]/.test(ref);

/** Names of the revisions of `repo` in the search index; the first one is the default branch. */
export const getIndexedRevisions = (repo: Pick<Repo, 'metadata'>): string[] => {
    const parsed = repoMetadataSchema.safeParse(repo.metadata);
    return parsed.success ? parsed.data.indexedRevisions ?? [] : [];
};

/** Finds `ref` in the index: as given, as a branch or as a tag. */
export const findIndexedRevision = (indexedRevisions: string[], ref: string): string | undefined => {
    const candidates = ref.startsWith('refs/') ? [ref] : [ref, `refs/heads/${ref}`, `refs/tags/${ref}`];
    return candidates.find((candidate) => indexedRevisions.includes(candidate));
};

/** Resolves `ref` to a commit of the repository clone; undefined when it doesn't exist. */
export const resolveCommit = async (repo: Repo, ref: string): Promise<string | undefined> => {
    try {
        const output = await runGit(getRepoPath(repo).path, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], REV_PARSE_TIMEOUT_MS);
        const commit = output.trim();
        return /^[0-9a-f]{40,64}$/.test(commit) ? commit : undefined;
    } catch {
        return undefined;
    }
};

/** Decides how `ref` of `repo` is searched. `ref` must pass isRevisionNameValid. */
export const resolveRepoRef = async (repo: Repo, ref: string | undefined): Promise<ResolvedRef> => {
    const name = ref?.trim();
    if (!name || name === 'HEAD') {
        return { kind: 'default' };
    }
    if (repo.defaultBranch && (name === repo.defaultBranch || name === `refs/heads/${repo.defaultBranch}`)) {
        return { kind: 'default' };
    }

    const indexedRevisions = getIndexedRevisions(repo);
    const revision = findIndexedRevision(indexedRevisions, name);
    if (revision !== undefined) {
        // The first indexed revision is the default branch, searched as `HEAD`.
        return revision === indexedRevisions[0] ? { kind: 'default' } : { kind: 'indexed', ref: name, revision };
    }

    const commit = await resolveCommit(repo, name);
    return commit ? { kind: 'unindexed', ref: name, commit } : { kind: 'missing', ref: name };
};
