import { Org, OrgRole } from "@sourcebot/db";
import { getOrgMetadata } from "@/lib/utils";

export type DeepSearchPermissions = { read: boolean, write: boolean };

export type DeepSearchSettings = {
    enabled: boolean;
    sharingEnabled: boolean;
    rolePermissions: Record<OrgRole, DeepSearchPermissions>;
    /** How many Deep Searches a single `code_finder` call counts as for entitlements. */
    codeFinderUsageWeight: number;
};

export const DEFAULT_DEEPSEARCH_SETTINGS: DeepSearchSettings = {
    enabled: true,
    sharingEnabled: false,
    rolePermissions: {
        OWNER: { read: true, write: true },
        MEMBER: { read: true, write: true },
        GUEST: { read: false, write: false },
    },
    codeFinderUsageWeight: 0.1,
};

export const getDeepSearchSettings = (org: Org): DeepSearchSettings => {
    const stored = getOrgMetadata(org)?.deepSearch ?? {};
    return {
        enabled: stored.enabled ?? DEFAULT_DEEPSEARCH_SETTINGS.enabled,
        sharingEnabled: stored.sharingEnabled ?? DEFAULT_DEEPSEARCH_SETTINGS.sharingEnabled,
        rolePermissions: {
            ...DEFAULT_DEEPSEARCH_SETTINGS.rolePermissions,
            ...(stored.rolePermissions as Partial<Record<OrgRole, DeepSearchPermissions>> | undefined),
        },
        codeFinderUsageWeight: stored.codeFinderUsageWeight ?? DEFAULT_DEEPSEARCH_SETTINGS.codeFinderUsageWeight,
    };
};
