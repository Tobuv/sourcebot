import { Org, OrgRole } from "@sourcebot/db";
import { getOrgMetadata } from "@/lib/utils";

export type DeepSearchPermissions = {
    read: boolean;
    write: boolean;
    /** Deep mode: long runs with a larger budget and fan_out batches of sub-agents. */
    deep: boolean;
};

export type DeepSearchSettings = {
    enabled: boolean;
    sharingEnabled: boolean;
    rolePermissions: Record<OrgRole, DeepSearchPermissions>;
    /** How many Deep Searches a single `code_finder` call counts as for entitlements. */
    codeFinderUsageWeight: number;
    /** How many Deep Searches each item of a fan_out batch counts as for entitlements. */
    fanoutItemUsageWeight: number;
};

export const DEFAULT_DEEPSEARCH_SETTINGS: DeepSearchSettings = {
    enabled: true,
    sharingEnabled: false,
    rolePermissions: {
        OWNER: { read: true, write: true, deep: true },
        MEMBER: { read: true, write: true, deep: false },
        GUEST: { read: false, write: false, deep: false },
    },
    codeFinderUsageWeight: 0.1,
    fanoutItemUsageWeight: 0.05,
};

export const getDeepSearchSettings = (org: Org): DeepSearchSettings => {
    const stored = getOrgMetadata(org)?.deepSearch ?? {};
    const storedRoles = (stored.rolePermissions ?? {}) as Partial<Record<OrgRole, Partial<DeepSearchPermissions>>>;
    const rolePermissions = Object.fromEntries(
        (Object.keys(DEFAULT_DEEPSEARCH_SETTINGS.rolePermissions) as OrgRole[]).map((role) => {
            const permissions = { ...DEFAULT_DEEPSEARCH_SETTINGS.rolePermissions[role], ...storedRoles[role] };
            // Deep mode runs questions, so it needs the permission to run them.
            return [role, { ...permissions, deep: permissions.deep && permissions.write }];
        }),
    ) as Record<OrgRole, DeepSearchPermissions>;
    return {
        enabled: stored.enabled ?? DEFAULT_DEEPSEARCH_SETTINGS.enabled,
        sharingEnabled: stored.sharingEnabled ?? DEFAULT_DEEPSEARCH_SETTINGS.sharingEnabled,
        rolePermissions,
        codeFinderUsageWeight: stored.codeFinderUsageWeight ?? DEFAULT_DEEPSEARCH_SETTINGS.codeFinderUsageWeight,
        fanoutItemUsageWeight: stored.fanoutItemUsageWeight ?? DEFAULT_DEEPSEARCH_SETTINGS.fanoutItemUsageWeight,
    };
};

export type DeepSearchPermissionOverrideValues = {
    canRead: boolean | null;
    canWrite: boolean | null;
    canDeep: boolean | null;
};

/**
 * The effective permissions of a user: their role's defaults, overridden by
 * their per-user override (null values fall back to the role default).
 */
export const resolvePermissions = (
    base: DeepSearchPermissions,
    override: DeepSearchPermissionOverrideValues | null | undefined,
): DeepSearchPermissions => {
    const read = override?.canRead ?? base.read;
    const write = override?.canWrite ?? base.write;
    // Deep mode runs questions, so it needs the permission to run them.
    const deep = (override?.canDeep ?? base.deep) && write;
    return { read, write, deep };
};
