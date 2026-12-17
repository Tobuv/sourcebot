import 'server-only';

import { invalidGitRef, notFound, ServiceError } from "@/lib/serviceError";
import { sew } from "@/middleware/sew";
import { withOptionalAuth } from "@/middleware/withAuth";
import { Repo } from "@sourcebot/db";
import { getRepoPath } from "@sourcebot/shared";
import micromatch from "micromatch";
import { getIndexedRevisions, isRevisionNameValid, resolveCommit } from "./resolveRef";
import { runGit } from "./runGit";

export const DEFAULT_LIST_BRANCHES_LIMIT = 100;
export const MAX_LIST_BRANCHES_LIMIT = 500;
const FOR_EACH_REF_TIMEOUT_MS = 20_000;

const RECORD_SEPARATOR = '\x1e';
const FIELD_SEPARATOR = '\x1f';
const FOR_EACH_REF_FORMAT = [
    '%1e%(refname)',
    '%(objecttype)',
    '%(objectname)',
    '%(*objecttype)',
    '%(*objectname)',
    '%(committerdate:iso-strict)',
    '%(*committerdate:iso-strict)',
    '%(contents:subject)',
    '%(*contents:subject)',
].join('%1f');

export type GitRefInfo = {
    /** Short name, e.g. `main` or `v2.12.0`. */
    name: string;
    /** Full name, e.g. `refs/heads/main`. */
    refName: string;
    type: 'branch' | 'tag';
    /** The commit the branch or tag points to (annotated tags are peeled). */
    commit: string;
    /** Committer date of that commit (ISO 8601). */
    date: string;
    subject: string;
    isDefault: boolean;
    /** In the search index (searched fast); others are searched live with git. */
    isIndexed: boolean;
};

export type ListGitRefsOptions = {
    /** Case-insensitive text in the name, or a glob on the name when it contains `*`. */
    query?: string;
    tagsOnly?: boolean;
    headsOnly?: boolean;
    /** Only branches and tags containing this commit (a full SHA). */
    containsCommit?: string;
    limit?: number;
    /** Whether the repository is in the search index at all (its default branch is then indexed). */
    isRepoIndexed?: boolean;
    /** Full names of the other indexed branches and tags. */
    indexedRefNames?: Set<string>;
    /** Short name of the default branch, used when HEAD can't be read. */
    defaultBranch?: string;
};

export type ListGitRefsResult = {
    refs: GitRefInfo[];
    /** Number of branches and tags matching the filters, before the limit. */
    totalCount: number;
};

const matchesQuery = (name: string, query: string | undefined): boolean => {
    const text = query?.trim();
    if (!text) {
        return true;
    }
    if (text.includes('*')) {
        return micromatch.isMatch(name, text, { nocase: true });
    }
    return name.toLowerCase().includes(text.toLowerCase());
};

/** Lists the branches and tags of the git repository at `repoPath`, newest commit first. */
export const listGitRefs = async (repoPath: string, options: ListGitRefsOptions = {}): Promise<ListGitRefsResult> => {
    const {
        query,
        tagsOnly = false,
        headsOnly = false,
        containsCommit,
        limit = DEFAULT_LIST_BRANCHES_LIMIT,
        isRepoIndexed = true,
        indexedRefNames = new Set<string>(),
        defaultBranch,
    } = options;

    // The default branch is the one HEAD points to (it is what the index searches as HEAD).
    let headBranch = defaultBranch;
    try {
        headBranch = (await runGit(repoPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], FOR_EACH_REF_TIMEOUT_MS)).trim() || defaultBranch;
    } catch {
        // Detached or missing HEAD: keep the default branch from the code host.
    }

    const namespaces = tagsOnly ? ['refs/tags'] : headsOnly ? ['refs/heads'] : ['refs/heads', 'refs/tags'];
    const output = await runGit(repoPath, [
        'for-each-ref',
        `--format=${FOR_EACH_REF_FORMAT}`,
        ...(containsCommit ? ['--contains', containsCommit] : []),
        ...namespaces,
    ], FOR_EACH_REF_TIMEOUT_MS);

    const refs: GitRefInfo[] = [];
    for (const record of output.split(RECORD_SEPARATOR)) {
        const [refName, objectType, objectName, peeledType, peeledName, date, peeledDate, subject, peeledSubject] =
            record.replace(/\n$/, '').split(FIELD_SEPARATOR);
        if (!refName || !objectName) {
            continue;
        }
        const isTag = refName.startsWith('refs/tags/');
        const name = refName.replace(/^refs\/(heads|tags)\//, '');
        // Tags of trees, blobs or other tags are skipped: they have no commit to search.
        const isAnnotatedTag = objectType === 'tag';
        if (isAnnotatedTag ? peeledType !== 'commit' : objectType !== 'commit') {
            continue;
        }
        if (!matchesQuery(name, query)) {
            continue;
        }
        const isDefault = !isTag && name === headBranch;
        refs.push({
            name,
            refName,
            type: isTag ? 'tag' : 'branch',
            commit: isAnnotatedTag ? peeledName : objectName,
            date: (isAnnotatedTag ? peeledDate : date) ?? '',
            subject: ((isAnnotatedTag ? peeledSubject : subject) ?? '').trim(),
            isDefault,
            isIndexed: isRepoIndexed && (isDefault || indexedRefNames.has(refName)),
        });
    }

    // The default branch first, then newest commit first.
    refs.sort((a, b) =>
        Number(b.isDefault) - Number(a.isDefault) ||
        (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0) ||
        a.name.localeCompare(b.name)
    );

    return {
        refs: refs.slice(0, Math.max(1, Math.min(limit, MAX_LIST_BRANCHES_LIMIT))),
        totalCount: refs.length,
    };
};

/** Full names of the branches and tags of `repo` in the search index (the default branch excluded). */
const getIndexedRefNames = (repo: Repo): Set<string> =>
    new Set(getIndexedRevisions(repo).filter((revision) => revision.startsWith('refs/')));

export type ListBranchesRequest = Omit<ListGitRefsOptions, 'isRepoIndexed' | 'indexedRefNames' | 'defaultBranch'> & {
    repo: string;
};

export type ListBranchesResponse = ListGitRefsResult & {
    /** The commit `containsCommit` resolved to. */
    containsCommit?: string;
};

/** Lists the branches and tags of a repository the user can access. */
export const listBranches = async ({ repo: repoName, containsCommit, ...options }: ListBranchesRequest): Promise<ListBranchesResponse | ServiceError> => sew(() =>
    withOptionalAuth(async ({ org, prisma }) => {
        const repo = await prisma.repo.findFirst({
            where: { name: repoName, orgId: org.id },
        });
        if (!repo) {
            return notFound(`Repository "${repoName}" not found.`);
        }

        let commit: string | undefined;
        const revision = containsCommit?.trim();
        if (revision) {
            if (!isRevisionNameValid(revision)) {
                return invalidGitRef(revision);
            }
            commit = await resolveCommit(repo, revision);
            if (!commit) {
                return notFound(`"${revision}" is not a commit, branch or tag of ${repoName}.`);
            }
        }

        const result = await listGitRefs(getRepoPath(repo).path, {
            ...options,
            containsCommit: commit,
            isRepoIndexed: repo.indexedAt !== null,
            indexedRefNames: getIndexedRefNames(repo),
            defaultBranch: repo.defaultBranch ?? undefined,
        });
        return { ...result, ...(commit ? { containsCommit: commit } : {}) };
    })
);
