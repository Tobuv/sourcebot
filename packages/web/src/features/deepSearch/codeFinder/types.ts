import { z } from "zod";
import type { ToolResult } from "@/features/tools/types";

export const CODE_FINDER_TOOL_NAME = 'code_finder';

export const codeFinderInputSchema = z.object({
    query: z.string().min(1).describe("What to locate, described in natural language, e.g. \"where HTTP requests are authenticated\" or \"the function that parses the config file and where it is called\". Be specific about what you need."),
    repo: z.string().min(1).describe("The repository to search, exactly as returned by list_repos (including the host prefix)."),
    revision: z.string().optional().describe("Branch, tag or commit to search. Defaults to the default branch."),
});
export type CodeFinderInput = z.infer<typeof codeFinderInputSchema>;

export const codeLocationSchema = z.object({
    path: z.string().describe("File path relative to the repository root."),
    startLine: z.number().int().positive().optional().describe("First relevant line (1-based)."),
    endLine: z.number().int().positive().optional().describe("Last relevant line (1-based)."),
    reason: z.string().describe("One sentence on why this location is relevant."),
});

export type CodeLocation = z.infer<typeof codeLocationSchema> & {
    /** Whether the sub-agent actually saw this file (in a search result or by reading it). */
    verified: boolean;
};

export type CodeFinderMetadata = {
    query: string;
    repo: string;
    revision?: string;
    summary: string;
    locations: CodeLocation[];
    /** Whether the sub-agent ran out of budget before reporting (the result may be incomplete). */
    incomplete: boolean;
    steps: number;
    searches: number;
    filesRead: number;
    inputTokens: number;
    outputTokens: number;
};

export type CodeFinderUITool = {
    input: CodeFinderInput;
    output: ToolResult<CodeFinderMetadata>;
};
