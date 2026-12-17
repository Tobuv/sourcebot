import {
    AfterExpr,
    AndExpr,
    ArchivedExpr,
    AuthorExpr,
    BeforeExpr,
    ContentExpr,
    ContextExpr,
    FileExpr,
    ForkExpr,
    LangExpr,
    MessageExpr,
    NegateExpr,
    OrExpr,
    ParenExpr,
    PrefixExpr,
    Program,
    QuotedTerm,
    RepoExpr,
    RepoSetExpr,
    RevisionExpr,
    SymExpr,
    SyntaxNode,
    Term,
    TypeExpr,
    VisibilityExpr,
    parser as baseParser,
} from '@sourcebot/query-language';

/**
 * Commit and diff search, Sourcegraph style: `type:commit` searches commit
 * messages, `type:diff` searches added/removed lines. Translates the search query
 * syntax into the criteria run against git history.
 *
 * Shared between the client (to detect the search type) and the server.
 */

export type CommitSearchType = 'commit' | 'diff';

export type CommitQuery = {
    type: CommitSearchType;
    /** All must match the commit message (git --grep, --all-match). Regexes. */
    messagePatterns: string[];
    /** All must match an added or removed line (type:diff). Regexes. */
    diffPatterns: string[];
    /** All must match `Name <email>`. Regexes. */
    authorPatterns: string[];
    excludeAuthorPatterns: string[];
    /** Regexes on the repository name (like repo:). */
    repoPatterns: string[];
    excludeRepoPatterns: string[];
    /** Exact repository names from reposet: / context: (all must be satisfied). */
    repoSets: string[][];
    contextNames: string[];
    /** Regexes on changed file paths (like file:). */
    filePatterns: string[];
    excludeFilePatterns: string[];
    since?: string;
    until?: string;
    ref?: string;
    /** `rev:*`: search the history of every branch and tag. */
    allBranches?: boolean;
    caseSensitive: boolean;
};

export class CommitQueryError extends Error {}

const parser = baseParser.configure({ strict: true });
const regexParser = baseParser.configure({ strict: true, dialect: 'regex' });

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const getChildren = (node: SyntaxNode): SyntaxNode[] => {
    const children: SyntaxNode[] = [];
    let child = node.firstChild;
    while (child) {
        children.push(child);
        child = child.nextSibling;
    }
    return children;
}

/** Splits `prefix:value` into its parts, removing quotes from the value. */
const readPrefix = (node: SyntaxNode, input: string) => {
    const text = input.substring(node.from, node.to);
    const colon = text.indexOf(':');
    const value = text.substring(colon + 1);
    return {
        prefix: text.substring(0, colon + 1),
        value: value.startsWith('"') && value.endsWith('"') && value.length >= 2
            ? value.slice(1, -1).replace(/\\"/g, '"')
            : value,
    };
}

/** The top-level expressions that are AND-ed together. */
const getConjuncts = (node: SyntaxNode | null): SyntaxNode[] => {
    if (!node) {
        return [];
    }
    if (node.type.id === Program) {
        return getConjuncts(node.firstChild);
    }
    if (node.type.id === AndExpr) {
        return getChildren(node).flatMap(getConjuncts);
    }
    if (node.type.id === ParenExpr) {
        // The parentheses themselves aren't nodes in the tree.
        return getChildren(node).flatMap(getConjuncts);
    }
    return [node];
}

const parseTree = (query: string, isRegexEnabled: boolean) => (isRegexEnabled ? regexParser : parser).parse(query);

/**
 * Returns the search type requested with `type:` (`commit` or `diff`), or undefined
 * for code search. Never throws.
 */
export const getCommitSearchType = (query: string, { isRegexEnabled = false }: { isRegexEnabled?: boolean } = {}): CommitSearchType | undefined => {
    try {
        const input = query;
        for (const node of getConjuncts(parseTree(query, isRegexEnabled).topNode)) {
            const prefix = node.type.id === PrefixExpr ? node.firstChild : null;
            if (prefix?.type.id === TypeExpr) {
                const type = readPrefix(prefix, input).value.toLowerCase();
                if (type === 'commit' || type === 'diff') {
                    return type;
                }
            }
        }
    } catch {
        // Invalid queries are reported by the search itself.
    }
    return undefined;
}

const UNSUPPORTED_PREFIXES: Record<number, string> = {
    [LangExpr]: 'lang:',
    [SymExpr]: 'sym:',
    [ArchivedExpr]: 'archived:',
    [ForkExpr]: 'fork:',
    [VisibilityExpr]: 'visibility:',
};

/**
 * Translates a `type:commit` / `type:diff` query into commit search criteria.
 * Throws CommitQueryError for queries that can't be run against git history.
 */
export const parseCommitQuery = (
    query: string,
    { isRegexEnabled = false, isCaseSensitivityEnabled = false }: { isRegexEnabled?: boolean; isCaseSensitivityEnabled?: boolean } = {},
): CommitQuery => {
    let tree;
    try {
        tree = parseTree(query, isRegexEnabled);
    } catch (error) {
        throw new CommitQueryError(`Failed to parse query "${query}": ${error instanceof Error ? error.message : String(error)}`);
    }

    const result: CommitQuery = {
        type: 'commit',
        messagePatterns: [],
        diffPatterns: [],
        authorPatterns: [],
        excludeAuthorPatterns: [],
        repoPatterns: [],
        excludeRepoPatterns: [],
        repoSets: [],
        contextNames: [],
        filePatterns: [],
        excludeFilePatterns: [],
        caseSensitive: isCaseSensitivityEnabled,
    };
    let type: CommitSearchType | undefined;
    const terms: string[] = [];
    // Search terms are literal unless regex mode is on.
    const toPattern = (value: string) => isRegexEnabled ? value : escapeRegex(value);

    const handlePrefix = (prefixNode: SyntaxNode, negated: boolean) => {
        const { prefix, value } = readPrefix(prefixNode, query);
        const id = prefixNode.type.id;

        if (UNSUPPORTED_PREFIXES[id]) {
            throw new CommitQueryError(`"${UNSUPPORTED_PREFIXES[id]}" is not supported with type:commit or type:diff.`);
        }
        if (!value) {
            throw new CommitQueryError(`"${prefix}" needs a value.`);
        }
        const onlyPositive = () => {
            if (negated) {
                throw new CommitQueryError(`"-${prefix}" is not supported with type:commit or type:diff.`);
            }
        };

        switch (id) {
            case TypeExpr: {
                onlyPositive();
                const requested = value.toLowerCase();
                if (requested !== 'commit' && requested !== 'diff') {
                    throw new CommitQueryError(`Unsupported type "${value}". Expected commit or diff.`);
                }
                if (type && type !== requested) {
                    throw new CommitQueryError('A query can only have one of type:commit or type:diff.');
                }
                type = requested;
                return;
            }
            case AuthorExpr:
                (negated ? result.excludeAuthorPatterns : result.authorPatterns).push(value);
                return;
            case MessageExpr:
                onlyPositive();
                result.messagePatterns.push(value);
                return;
            case BeforeExpr:
                onlyPositive();
                result.until = value;
                return;
            case AfterExpr:
                onlyPositive();
                result.since = value;
                return;
            case RepoExpr:
                (negated ? result.excludeRepoPatterns : result.repoPatterns).push(value);
                return;
            case FileExpr:
                (negated ? result.excludeFilePatterns : result.filePatterns).push(value);
                return;
            case RevisionExpr:
                onlyPositive();
                if (value === '*') {
                    result.allBranches = true;
                    delete result.ref;
                } else {
                    result.ref = value;
                    delete result.allBranches;
                }
                return;
            case RepoSetExpr:
                onlyPositive();
                result.repoSets.push(value.split(',').map((name) => name.trim()).filter(Boolean));
                return;
            case ContextExpr:
                onlyPositive();
                result.contextNames.push(value);
                return;
            case ContentExpr:
                onlyPositive();
                terms.push(toPattern(value));
                return;
            default:
                throw new CommitQueryError(`"${prefix}" is not supported with type:commit or type:diff.`);
        }
    };

    for (const node of getConjuncts(tree.topNode)) {
        switch (node.type.id) {
            case Term:
                terms.push(toPattern(query.substring(node.from, node.to)));
                break;
            case QuotedTerm:
                terms.push(toPattern(query.substring(node.from + 1, node.to - 1).replace(/\\"/g, '"')));
                break;
            case PrefixExpr:
                if (node.firstChild) {
                    handlePrefix(node.firstChild, false);
                }
                break;
            case NegateExpr: {
                const child = node.getChild('PrefixExpr');
                if (!child?.firstChild) {
                    throw new CommitQueryError('Negated groups are not supported with type:commit or type:diff.');
                }
                handlePrefix(child.firstChild, true);
                break;
            }
            case OrExpr:
                throw new CommitQueryError('"or" is not supported with type:commit or type:diff.');
            default:
                throw new CommitQueryError(`Unsupported expression in commit search: ${query.substring(node.from, node.to)}`);
        }
    }

    if (!type) {
        throw new CommitQueryError('Commit search needs type:commit or type:diff.');
    }
    result.type = type;

    // Bare terms search the commit message (type:commit) or the changed lines (type:diff).
    if (type === 'commit') {
        result.messagePatterns.push(...terms);
    } else {
        result.diffPatterns.push(...terms);
    }

    if (result.messagePatterns.length === 0 && result.diffPatterns.length === 0 && result.authorPatterns.length === 0) {
        throw new CommitQueryError(type === 'diff'
            ? 'Add a search term to match changed lines (or author:/message:), e.g. type:diff retryPolicy'
            : 'Add a search term to match commit messages (or author:), e.g. type:commit fix timeout');
    }

    return result;
}
