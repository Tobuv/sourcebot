import { z } from "zod";

/** Skip reasons assigned by the system (not by extractors). */
export const SYSTEM_SKIP_REASONS = {
    submodule: "Git submodule",
    symlink: "Symbolic link",
    lfs_pointer: "Git LFS pointer (the content is not stored in the repository)",
    binary: "Binary file",
    too_large: "File exceeds the size limit",
} as const;
export type SystemSkipReason = keyof typeof SYSTEM_SKIP_REASONS;

/** Error categories of files. */
export const FILE_ERROR_REASONS = {
    extract_error: "The extractor failed",
    parse_error: "The file could not be parsed",
    decode: "The file is not valid UTF-8 text",
    timeout: "Extraction timed out",
    no_result: "No result was produced for the file",
    invalid_record: "A record does not match the record schema",
    invalid_skip: "The extractor skipped the file for a reason not listed in the plan",
    count_mismatch: "The number of records differs from the expected count",
    no_stage: "The file is in scope but no stage processes it",
} as const;
export type FileErrorReason = keyof typeof FILE_ERROR_REASONS;

/** Repository level gaps. */
export const REPO_GAP_REASONS = {
    not_indexed: "The repository has not been indexed yet",
    snapshot_failed: "The repository snapshot could not be exported",
    permission_revoked: "The user no longer has access to the repository",
    repo_not_found: "The repository no longer exists",
    ref_not_found: "The requested ref does not exist in the repository",
} as const;
export type RepoGapReason = keyof typeof REPO_GAP_REASONS;

export const sweepRunStatsSchema = z.object({
    repos: z.number(),
    reposWithGaps: z.number(),
    filesTotal: z.number(),
    filesInScope: z.number(),
    processed: z.number(),
    skipped: z.number(),
    skippedByReason: z.record(z.number()),
    errors: z.number(),
    errorsByReason: z.record(z.number()),
    countMismatch: z.number(),
    zeroRecords: z.number(),
    records: z.number(),
    recordsByStage: z.record(z.number()),
    outOfScopeCandidates: z.number(),
    unexplainedCandidates: z.number(),
    inScopeWithoutSignature: z.number(),
    /** Stages without an `expectedCount` (layer 3 is not checked for them). */
    stagesWithoutCountCheck: z.array(z.string()),
    /** Derive steps and the comparison (named `comparison`), in execution order. */
    derived: z.array(z.object({
        name: z.string(),
        columns: z.array(z.object({ name: z.string(), type: z.enum(["text", "numeric", "boolean", "jsonb"]) })),
        rows: z.number(),
        error: z.string().optional(),
    })),
    comparisonRows: z.number().nullable(),
});
export type SweepRunStats = z.infer<typeof sweepRunStatsSchema>;
