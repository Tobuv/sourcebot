import { z } from "zod";
import { searchScopeSchema, type SearchScope } from "@/features/deepSearch/message/types";
import { MAX_DEFAULT_SCOPES } from "./defaultScopes";

export const MAX_SCOPE_GROUPS = 100;
export const MAX_SCOPE_GROUP_NAME_LENGTH = 50;

export const scopeGroupNameSchema = z.string().trim().min(1).max(MAX_SCOPE_GROUP_NAME_LENGTH);

export const saveScopeGroupSchema = z.object({
    name: scopeGroupNameSchema,
    scopes: z.array(searchScopeSchema).min(1).max(MAX_DEFAULT_SCOPES),
    /** Replace the group that already has this name instead of failing. */
    overwrite: z.boolean().optional(),
});
export type SaveScopeGroupRequest = z.infer<typeof saveScopeGroupSchema>;

export type ScopeGroup = {
    id: string;
    name: string;
    /** The scopes the user can currently see. */
    scopes: SearchScope[];
    /** How many scopes were deleted or are no longer visible to the user. */
    missingCount: number;
};
