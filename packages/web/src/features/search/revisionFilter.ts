import { isAndQuery, isBranchQuery, isNotQuery, isOrQuery, QueryIR } from './ir';

/**
 * Restricts a search to one revision. Revisions in the index are named by their
 * full ref (e.g. `refs/heads/release/2.3`); the default branch of a repository
 * is also matched by `HEAD`.
 */
export type RevisionFilter = {
    /** Exact names of the revision in the index. */
    revisions: string[];
    /** Repositories whose default branch is the requested revision: searched at `HEAD`. */
    defaultBranchRepos?: string[];
};

/** The names `ref` may have in the index: as given when it is a full ref, else as a branch or a tag. */
export const indexedRevisionCandidates = (ref: string): string[] =>
    ref.startsWith('refs/') ? [ref] : [`refs/heads/${ref}`, `refs/tags/${ref}`];

/** Replaces `rev:` filters by `true`: the revision filter decides the revision. */
const stripBranches = (query: QueryIR): QueryIR => {
    if (isBranchQuery(query)) {
        return { const: true, query: 'const' };
    }
    if (isAndQuery(query)) {
        return { and: { children: (query.and.children ?? []).map(stripBranches) }, query: 'and' };
    }
    if (isOrQuery(query)) {
        return { or: { children: (query.or.children ?? []).map(stripBranches) }, query: 'or' };
    }
    if (isNotQuery(query) && query.not.child) {
        return { not: { child: stripBranches(query.not.child) }, query: 'not' };
    }
    return query;
};

/** Returns `query` restricted to the revision in `filter` (exact branch names, no substring match). */
export const applyRevisionFilter = (query: QueryIR, filter: RevisionFilter): QueryIR => {
    const alternatives: QueryIR[] = filter.revisions.map((revision) => ({
        branch: { pattern: revision, exact: true },
        query: 'branch',
    }));
    if (filter.defaultBranchRepos && filter.defaultBranchRepos.length > 0) {
        alternatives.push({
            and: {
                children: [
                    {
                        repo_set: { set: Object.fromEntries(filter.defaultBranchRepos.map((repo) => [repo, true])) },
                        query: 'repo_set',
                    },
                    { branch: { pattern: 'HEAD', exact: true }, query: 'branch' },
                ],
            },
            query: 'and',
        });
    }
    return {
        and: {
            children: [
                stripBranches(query),
                alternatives.length > 0 ? { or: { children: alternatives }, query: 'or' } : { const: false, query: 'const' },
            ],
        },
        query: 'and',
    };
};
