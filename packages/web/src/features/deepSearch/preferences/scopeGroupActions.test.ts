import { Prisma } from "@sourcebot/db";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { SearchScope } from "@/features/deepSearch/message/types";

const mocks = vi.hoisted(() => ({
    group: { findMany: vi.fn(), count: vi.fn(), create: vi.fn(), upsert: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn() },
    repo: { findMany: vi.fn() },
}));

vi.mock("server-only", () => ({}));
vi.mock("@/middleware/sew", () => ({ sew: (fn: () => unknown) => fn() }));
vi.mock("@/middleware/withAuth", () => ({
    withAuth: (fn: (context: unknown) => unknown) => fn({
        org: { id: 1 },
        user: { id: 'me' },
        prisma: { deepSearchScopeGroup: mocks.group, repo: mocks.repo },
    }),
}));

import { deleteDeepSearchScopeGroup, getDeepSearchScopeGroups, renameDeepSearchScopeGroup, saveDeepSearchScopeGroup } from "./scopeGroupActions";
import { MAX_SCOPE_GROUPS } from "./scopeGroups";

const scope = (value: string): SearchScope => ({ type: 'repo', value, name: value, codeHostType: 'github' });
const mine = { orgId: 1, userId: 'me' };
const uniqueViolation = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });

beforeEach(() => {
    vi.resetAllMocks();
    // The only repository the user can see.
    mocks.repo.findMany.mockResolvedValue([{ name: 'org/a', displayName: 'org/a', external_codeHostType: 'github' }]);
    mocks.group.count.mockResolvedValue(0);
});

test('lists the groups of the caller without the repositories they cannot see', async () => {
    mocks.group.findMany.mockResolvedValue([
        { id: '1', name: 'A', scopes: [scope('org/a'), scope('org/secret')] },
        { id: '2', name: 'B', scopes: 'malformed' },
    ]);
    expect(await getDeepSearchScopeGroups()).toEqual([
        { id: '1', name: 'A', scopes: [scope('org/a')], missingCount: 1 },
        { id: '2', name: 'B', scopes: [], missingCount: 0 },
    ]);
    expect(mocks.group.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: mine }));
});

describe('saving', () => {
    test('stores only the scopes the caller can see', async () => {
        mocks.group.create.mockResolvedValue({ id: 'new' });
        expect(await saveDeepSearchScopeGroup({ name: ' A ', scopes: [scope('org/a'), scope('org/secret')] })).toEqual({ id: 'new' });
        expect(mocks.group.create).toHaveBeenCalledWith(expect.objectContaining({ data: { ...mine, name: 'A', scopes: [scope('org/a')] } }));

        expect(await saveDeepSearchScopeGroup({ name: 'A', scopes: [scope('org/secret')] })).toMatchObject({ statusCode: 400 });
    });

    test('replaces an existing group only when asked to', async () => {
        mocks.group.create.mockRejectedValue(uniqueViolation);
        expect(await saveDeepSearchScopeGroup({ name: 'A', scopes: [scope('org/a')] })).toMatchObject({ statusCode: 409 });

        mocks.group.upsert.mockResolvedValue({ id: '1' });
        expect(await saveDeepSearchScopeGroup({ name: 'A', scopes: [scope('org/a')], overwrite: true })).toEqual({ id: '1' });
        expect(mocks.group.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { orgId_userId_name: { ...mine, name: 'A' } } }));
    });

    test('rejects empty names, empty selections and too many groups', async () => {
        expect(await saveDeepSearchScopeGroup({ name: '  ', scopes: [scope('org/a')] })).toMatchObject({ statusCode: 400 });
        expect(await saveDeepSearchScopeGroup({ name: 'A', scopes: [] })).toMatchObject({ statusCode: 400 });
        mocks.group.count.mockResolvedValue(MAX_SCOPE_GROUPS);
        expect(await saveDeepSearchScopeGroup({ name: 'A', scopes: [scope('org/a')] })).toMatchObject({ statusCode: 400 });
        expect(mocks.group.create).not.toHaveBeenCalled();
    });
});

test('only renames and deletes groups of the caller', async () => {
    mocks.group.updateMany.mockResolvedValue({ count: 0 });
    expect(await renameDeepSearchScopeGroup('of-someone-else', 'B')).toMatchObject({ statusCode: 404 });
    expect(mocks.group.updateMany).toHaveBeenCalledWith({ where: { id: 'of-someone-else', ...mine }, data: { name: 'B' } });

    mocks.group.updateMany.mockRejectedValue(uniqueViolation);
    expect(await renameDeepSearchScopeGroup('1', 'B')).toMatchObject({ statusCode: 409 });

    await deleteDeepSearchScopeGroup('of-someone-else');
    expect(mocks.group.deleteMany).toHaveBeenCalledWith({ where: { id: 'of-someone-else', ...mine } });
});
