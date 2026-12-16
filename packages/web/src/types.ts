import { z } from "zod";

export const orgMetadataSchema = z.object({
    anonymousAccessEnabled: z.boolean().optional(),
    /**
     * Text attachment size limits for Ask (Settings → Ask). Kept loose here so an
     * out-of-range value can't invalidate the rest of the metadata; it is
     * validated with `attachmentLimitsSchema` when read and written.
     */
    chatAttachmentLimits: z.record(z.string(), z.number()).optional(),
    /** Deep Search settings (Settings → Deep Search). See `features/deepSearch/settings.ts` for defaults. */
    deepSearch: z.object({
        enabled: z.boolean().optional(),
        sharingEnabled: z.boolean().optional(),
        rolePermissions: z.record(z.string(), z.object({
            read: z.boolean(),
            write: z.boolean(),
            /** Deep mode: long runs and fan_out batches. */
            deep: z.boolean().optional(),
        })).optional(),
        codeFinderUsageWeight: z.number().optional(),
        fanoutItemUsageWeight: z.number().optional(),
    }).optional(),
})

export const demoSearchScopeSchema = z.object({
    id: z.number(),
    displayName: z.string(),
    value: z.string(),
    type: z.enum(["repo", "reposet"]),
    codeHostType: z.string().optional(),
})

export const demoSearchExampleSchema = z.object({
    title: z.string(),
    description: z.string(),
    url: z.string(),
    searchScopes: z.array(z.number())
})

export const demoExamplesSchema = z.object({
    searchScopes: demoSearchScopeSchema.array(),
    searchExamples: demoSearchExampleSchema.array(),
})

export type OrgMetadata = z.infer<typeof orgMetadataSchema>;
export type DemoExamples = z.infer<typeof demoExamplesSchema>;
export type DemoSearchScope = z.infer<typeof demoSearchScopeSchema>;
export type DemoSearchExample = z.infer<typeof demoSearchExampleSchema>;