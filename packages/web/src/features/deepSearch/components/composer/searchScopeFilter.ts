import type { SearchScope } from "@/features/deepSearch/message/types";

/**
 * The filter of the scope selector:
 * - words separated by spaces must all match (`payment api`),
 * - a leading `-` excludes (`payment -test`),
 * - alternatives are separated by commas, semicolons or line breaks (`payment, billing`), so
 *   that a list of repositories can be pasted. In such a list, an entry that is exactly the
 *   name of a repository only matches that repository.
 */
const ALTERNATIVE_SEPARATOR = /[,;\n\r，；、]+/;

/**
 * The repository names a clone URL can stand for. The host is optional, since the SSH and web
 * addresses of a self-hosted code host often differ (e.g. in their port).
 */
const getNamesFromCloneUrl = (text: string): string[] => {
    const match = /^(?:[a-z+]+:\/\/(?:[^@/\s]+@)?([^/\s]+)\/|git@([^:/\s]+):)(\S+)$/i.exec(text);
    if (!match) {
        return [];
    }
    const path = match[3].replace(/\/+$/, '').replace(/\.git$/i, '');
    return [`${match[1] ?? match[2]}/${path}`, path];
};

const getNames = (scope: SearchScope) => [scope.name.toLowerCase(), scope.value.toLowerCase()];

export const filterSearchScopes = <T extends SearchScope>(items: T[], query: string): { items: T[], unmatched: string[] } => {
    const alternatives = query
        .split(ALTERNATIVE_SEPARATOR)
        .map((text) => text.trim())
        .filter((text) => text.length > 0);

    if (alternatives.length === 0) {
        return { items, unmatched: [] };
    }

    const isList = alternatives.length > 1;
    const names = new Map(items.map((item) => [item, getNames(item)]));
    const matched = new Set<T>();
    const unmatched: string[] = [];
    // An alternative with only exclusions (`payment, -test`) applies to the whole list.
    const excludedEverywhere: string[] = [];
    let hasIncludingAlternative = false;

    for (const alternative of alternatives) {
        const text = alternative.toLowerCase();
        const urlNames = getNamesFromCloneUrl(text);
        const words = (urlNames[0] ?? text).split(/\s+/);
        const excluded = words.filter((word) => word.startsWith('-')).map((word) => word.slice(1)).filter(Boolean);
        const included = words.filter((word) => !word.startsWith('-'));

        if (included.length === 0) {
            excludedEverywhere.push(...excluded);
            continue;
        }

        hasIncludingAlternative = true;
        const exactNames = urlNames.length > 0 ? urlNames : isList ? [text] : [];
        const exact = exactNames
            .map((exactName) => items.filter((item) => names.get(item)!.includes(exactName)))
            .find((found) => found.length > 0) ?? [];
        const matches = exact.length > 0 ? exact : items.filter((item) => {
            const itemNames = names.get(item)!;
            const contains = (word: string) => itemNames.some((name) => name.includes(word));
            return included.every(contains) && !excluded.some(contains);
        });
        matches.forEach((item) => matched.add(item));
        if (matches.length === 0) {
            unmatched.push(alternative);
        }
    }

    return {
        items: items.filter((item) =>
            (!hasIncludingAlternative || matched.has(item))
            && !excludedEverywhere.some((word) => names.get(item)!.some((name) => name.includes(word)))),
        // Only worth reporting for lists: a single term without results shows an empty list.
        unmatched: isList ? unmatched : [],
    };
};

const getKey = (scope: SearchScope) => `${scope.type}:${scope.value}`;

export const getSearchScopeKeys = (scopes: SearchScope[]) => new Set(scopes.map(getKey));

export const isScopeIn = (keys: Set<string>, scope: SearchScope) => keys.has(getKey(scope));

/** Adds the items to the selection, or removes them when all of them are already selected. */
export const toggleSearchScopes = (selected: SearchScope[], items: SearchScope[]): SearchScope[] => {
    const selectedKeys = getSearchScopeKeys(selected);
    const missing = items.filter((item) => !isScopeIn(selectedKeys, item));
    if (missing.length > 0) {
        return [...selected, ...missing];
    }
    const itemKeys = getSearchScopeKeys(items);
    return selected.filter((scope) => !isScopeIn(itemKeys, scope));
};
