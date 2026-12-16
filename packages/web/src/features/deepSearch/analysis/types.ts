import { z } from "zod";
import type { ToolResult } from "@/features/tools/types";
import type { ArtifactInfo } from "../artifacts/types";

export const RUN_ANALYSIS_TOOL_NAME = 'run_analysis';
export const READ_ARTIFACT_TOOL_NAME = 'read_artifact';

export const runAnalysisInputSchema = z.object({
    description: z.string().min(1).max(200).describe('One short sentence describing what the analysis computes, shown to the user.'),
    code: z.string().min(1).max(50_000).describe('The JavaScript to run: the body of an async function. Use `await` with the `sb` functions and `return` the result.'),
});
export type RunAnalysisInput = z.infer<typeof runAnalysisInputSchema>;

export type RunAnalysisMetadata = {
    description: string;
    code: string;
    ok: boolean;
    error?: string;
    /** The beginning of the JSON result. */
    resultPreview?: string;
    resultTruncated: boolean;
    logs: string[];
    /** Problems the analysis code should know about, e.g. incomplete searches. */
    warnings?: string[];
    hostCalls: number;
    durationMs: number;
    artifacts: ArtifactInfo[];
};

export type RunAnalysisUITool = {
    input: RunAnalysisInput;
    output: ToolResult<RunAnalysisMetadata>;
};

export const readArtifactInputSchema = z.object({
    artifact: z.string().min(1).describe('The id or file name of a file exported earlier in this conversation.'),
});
export type ReadArtifactInput = z.infer<typeof readArtifactInputSchema>;

export type ReadArtifactMetadata = ArtifactInfo & { truncated: boolean };

export type ReadArtifactUITool = {
    input: ReadArtifactInput;
    output: ToolResult<ReadArtifactMetadata>;
};
