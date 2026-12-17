import type { QueryIR } from "../ir";

/** The nodes that must all match: the top-level node, or the children of a top-level `and`. */
export const getConjuncts = (ir: QueryIR): QueryIR[] => ir.and ? (ir.and.children ?? []).flatMap(getConjuncts) : [ir];

/** The revision of a query's `rev:` filter (undefined without one, or for `rev:*`). */
export const getQueryRevision = (ir: QueryIR): string | undefined => {
    const revisions = getConjuncts(ir).flatMap((node) => node.branch?.pattern ? [node.branch.pattern] : []);
    if (new Set(revisions).size > 1) {
        throw new Error(`The query has more than one rev: (${revisions.join(', ')}); search one revision at a time.`);
    }
    return revisions[0];
};

/** Whether `name` passes the query's top-level repo:, -repo:, reposet: and context: filters. */
export const createRepoFilter = (ir: QueryIR): ((name: string) => boolean) | undefined => {
    const checks: ((name: string) => boolean)[] = [];
    for (const node of getConjuncts(ir)) {
        const negated = node.not?.child;
        const target = negated ?? node;
        if (target.repo?.regexp !== undefined) {
            let regex: RegExp;
            try {
                regex = new RegExp(target.repo.regexp);
            } catch {
                continue;
            }
            checks.push((name) => regex.test(name) !== !!negated);
        } else if (target.repo_set && !negated) {
            const set = new Set(Object.keys(target.repo_set.set ?? {}));
            checks.push((name) => set.has(name));
        }
    }
    return checks.length > 0 ? (name) => checks.every((check) => check(name)) : undefined;
};
