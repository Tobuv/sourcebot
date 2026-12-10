import { describe, expect, test } from 'vitest';
import { ErrorCode } from '@/lib/errorCodes';
import { findInaccessibleRepoAccess } from './repoAccess';

type Repo = { id: number, name: string, orgId: number };

const REPOS: Repo[] = [
    { id: 1, name: 'github.com/acme/public', orgId: 1 },
    { id: 2, name: 'github.com/acme/secret', orgId: 1 },
    { id: 3, name: 'github.com/other/repo', orgId: 2 },
];

/** A minimal repo client over a fixed list, optionally limited to the repositories a viewer can access. */
const client = (visibleIds?: number[]) => {
    const visible = REPOS.filter((repo) => !visibleIds || visibleIds.includes(repo.id));
    const matches = (repo: Repo, where: { orgId: number, id?: { in: number[] }, name?: { in: string[] } }) =>
        repo.orgId === where.orgId &&
        (!where.id || where.id.in.includes(repo.id)) &&
        (!where.name || where.name.in.includes(repo.name));
    return {
        repo: {
            findMany: (async ({ where }: { where: Parameters<typeof matches>[1] }) =>
                visible.filter((repo) => matches(repo, where)).map((repo) => ({ id: repo.id }))) as never,
            count: (async ({ where }: { where: Parameters<typeof matches>[1] }) =>
                visible.filter((repo) => matches(repo, where)).length) as never,
        },
    };
};

const check = (visibleIds: number[], refs: { repoIds?: number[], repoNames?: string[] }) =>
    findInaccessibleRepoAccess({ orgId: 1, unscoped: client(), scoped: client(visibleIds) }, refs);

describe('findInaccessibleRepoAccess', () => {
    test('allows viewers who can access every referenced repository', async () => {
        expect(await check([1, 2], { repoIds: [1, 2] })).toBeUndefined();
        expect(await check([1], { repoNames: ['github.com/acme/public'] })).toBeUndefined();
    });

    test('denies viewers missing access to a repository referenced by id', async () => {
        const denied = await check([1], { repoIds: [1, 2] });
        expect(denied?.statusCode).toBe(403);
        expect(denied?.errorCode).toBe(ErrorCode.DEEPSEARCH_REPO_ACCESS_DENIED);
    });

    test('denies viewers missing access to a repository that only appears in sources', async () => {
        expect(await check([1], { repoIds: [1], repoNames: ['github.com/acme/secret'] })).toBeDefined();
    });

    test('ignores repositories that no longer exist or belong to another org', async () => {
        expect(await check([1], { repoIds: [1, 99], repoNames: ['github.com/gone/repo', 'github.com/other/repo'] })).toBeUndefined();
    });

    test('allows conversations that reference no repositories', async () => {
        expect(await check([], {})).toBeUndefined();
    });
});
