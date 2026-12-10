import { describe, expect, it } from "vitest";
import { MAX_DEFAULT_SCOPES, resolveDefaultScopes } from "./defaultScopes";

const targets = {
    repos: [
        { name: 'github.com/acme/app', displayName: 'acme/app', codeHostType: 'github' },
        { name: 'github.com/acme/lib', displayName: null, codeHostType: 'github' },
    ],
    contexts: [{ name: 'backend', repoCount: 7 }],
};

describe('resolveDefaultScopes', () => {
    it('keeps visible scopes, refreshes their names and drops the rest', () => {
        const result = resolveDefaultScopes([
            { type: 'repo', value: 'github.com/acme/app', name: 'old name', codeHostType: 'github' },
            { type: 'repo', value: 'github.com/acme/lib', name: 'lib', codeHostType: 'github' },
            { type: 'repo', value: 'github.com/acme/app', name: 'duplicate', codeHostType: 'github' },
            { type: 'repo', value: 'github.com/acme/secret', name: 'secret', codeHostType: 'github' },
            { type: 'reposet', value: 'backend', name: 'backend', repoCount: 3 },
            { type: 'reposet', value: 'deleted', name: 'deleted', repoCount: 1 },
        ], targets);

        expect(result.scopes).toEqual([
            { type: 'repo', value: 'github.com/acme/app', name: 'acme/app', codeHostType: 'github' },
            { type: 'repo', value: 'github.com/acme/lib', name: 'lib', codeHostType: 'github' },
            { type: 'reposet', value: 'backend', name: 'backend', repoCount: 7 },
        ]);
        expect(result.missing.map((scope) => scope.value)).toEqual(['github.com/acme/secret', 'deleted']);
    });

    it('ignores malformed or oversized stored values', () => {
        expect(resolveDefaultScopes(null, targets)).toEqual({ scopes: [], missing: [] });
        expect(resolveDefaultScopes([{ type: 'repo' }], targets)).toEqual({ scopes: [], missing: [] });
        const tooMany = Array.from({ length: MAX_DEFAULT_SCOPES + 1 }, () => ({ type: 'reposet', value: 'backend', name: 'backend', repoCount: 1 }));
        expect(resolveDefaultScopes(tooMany, targets).scopes).toEqual([]);
    });
});
