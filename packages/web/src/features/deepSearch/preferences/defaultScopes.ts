import { z } from "zod";
import { searchScopeSchema, type SearchScope } from "@/features/deepSearch/message/types";

export const MAX_DEFAULT_SCOPES = 1000;

export const defaultScopesSchema = z.array(searchScopeSchema).max(MAX_DEFAULT_SCOPES);

export type ScopeRepo = { name: string, displayName?: string | null, codeHostType: string };
export type ScopeContext = { name: string, repoCount: number };

/**
 * Resolves stored default scopes against the repositories and search contexts
 * the user can currently see: unknown entries are dropped (deleted, or no
 * longer visible) and names and repository counts are refreshed.
 */
export const resolveDefaultScopes = (
    stored: unknown,
    { repos, contexts }: { repos: ScopeRepo[], contexts: ScopeContext[] },
): { scopes: SearchScope[], missing: SearchScope[] } => {
    const parsed = defaultScopesSchema.safeParse(stored);
    if (!parsed.success) {
        return { scopes: [], missing: [] };
    }
    const reposByName = new Map(repos.map((repo) => [repo.name, repo]));
    const contextsByName = new Map(contexts.map((context) => [context.name, context]));
    const scopes: SearchScope[] = [];
    const missing: SearchScope[] = [];
    const seen = new Set<string>();

    for (const scope of parsed.data) {
        const key = `${scope.type}:${scope.value}`;
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        if (scope.type === 'repo') {
            const repo = reposByName.get(scope.value);
            if (!repo) {
                missing.push(scope);
                continue;
            }
            scopes.push({
                type: 'repo',
                value: repo.name,
                name: repo.displayName || repo.name.split('/').pop() || repo.name,
                codeHostType: repo.codeHostType,
            });
        } else {
            const context = contextsByName.get(scope.value);
            if (!context) {
                missing.push(scope);
                continue;
            }
            scopes.push({ type: 'reposet', value: context.name, name: context.name, repoCount: context.repoCount });
        }
    }
    return { scopes, missing };
};
