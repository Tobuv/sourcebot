import { describe, expect, test, vi } from 'vitest';
import type { Org } from '@sourcebot/db';
import { getDeepSearchSettings, resolvePermissions } from './settings';

vi.mock('@/lib/utils', () => ({
    getOrgMetadata: (org: { metadata: unknown }) => org.metadata,
}));

const org = (deepSearch: unknown) => ({ metadata: { deepSearch } }) as unknown as Org;

describe('getDeepSearchSettings', () => {
    test('only owners may use deep mode by default', () => {
        const { rolePermissions } = getDeepSearchSettings(org(undefined));
        expect(rolePermissions.OWNER.deep).toBe(true);
        expect(rolePermissions.MEMBER).toEqual({ read: true, write: true, deep: false });
        expect(rolePermissions.GUEST.deep).toBe(false);
    });

    test('keeps the deep mode default of roles stored before it existed', () => {
        const { rolePermissions } = getDeepSearchSettings(org({
            rolePermissions: { OWNER: { read: true, write: true }, MEMBER: { read: true, write: false } },
        }));
        expect(rolePermissions.OWNER.deep).toBe(true);
        expect(rolePermissions.MEMBER).toEqual({ read: true, write: false, deep: false });
    });

    test('deep mode needs the permission to run questions', () => {
        const { rolePermissions } = getDeepSearchSettings(org({
            rolePermissions: { MEMBER: { read: true, write: false, deep: true } },
        }));
        expect(rolePermissions.MEMBER.deep).toBe(false);
    });

    test('reads the usage weights', () => {
        expect(getDeepSearchSettings(org({ fanoutItemUsageWeight: 0.2 })).fanoutItemUsageWeight).toBe(0.2);
        expect(getDeepSearchSettings(org(undefined)).fanoutItemUsageWeight).toBe(0.05);
    });
});

describe('resolvePermissions', () => {
    const member = { read: true, write: true, deep: false };

    test('uses the role default without override', () => {
        expect(resolvePermissions(member, null)).toEqual(member);
        expect(resolvePermissions(member, { canRead: null, canWrite: null, canDeep: null })).toEqual(member);
    });

    test('applies an override per permission', () => {
        expect(resolvePermissions(member, { canRead: null, canWrite: null, canDeep: true })).toEqual({ read: true, write: true, deep: true });
        expect(resolvePermissions({ ...member, deep: true }, { canRead: true, canWrite: false, canDeep: null })).toEqual({ read: true, write: false, deep: false });
    });
});
