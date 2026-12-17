import { tool } from "ai";
import { env } from "@sourcebot/shared";
import _dedent from "dedent";
import type { ToolResult } from "@/features/tools/types";
import {
    READ_ARTIFACT_TOOL_NAME,
    ReadArtifactInput,
    readArtifactInputSchema,
    ReadArtifactMetadata,
    RUN_ANALYSIS_TOOL_NAME,
    RunAnalysisInput,
    runAnalysisInputSchema,
    RunAnalysisMetadata,
} from "../analysis/types";
import { findConversationArtifact, readArtifactContent } from "../artifacts/artifacts.server";
import { ARTIFACT_TYPES, ArtifactInfo, MAX_ARTIFACT_BYTES, MAX_ARTIFACTS_PER_QUESTION } from "../artifacts/types";
import { DEFAULT_SANDBOX_LIMITS, runSandbox, type HostFunction } from "../sandbox/sandbox";
import { ANALYSIS_LIMITS, createAnalysisHost } from "./analysisHost";
import type { RunContext } from "./context";
import { withToolMiddleware } from "./toolMiddleware";

const dedent = _dedent.withOptions({ alignValues: true });

/** Analyses one run may start. */
export const MAX_ANALYSES_PER_RUN = 30;
const RESULT_PREVIEW_CHARS = 2_000;
const LOG_PREVIEW_LINES = 50;
const MAX_READ_ARTIFACT_CHARS = 20_000;
const MAX_WARNINGS = 20;
/** An analysis that only reads up to this many files is a file read in disguise. */
const MAX_FILE_READS_HINTED = 2;
const READ_FILE_HINT = 'This analysis only read files. To read a file or a range of lines, use `read_file` instead: it is cheaper and avoids reading the same lines twice. Use analyses for work over many results.';

const formatBytes = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

export const formatAnalysisOutput = (metadata: Omit<RunAnalysisMetadata, 'resultPreview'> & { result?: string }) => {
    const parts: string[] = [];
    const seconds = (metadata.durationMs / 1000).toFixed(1);
    if (metadata.ok) {
        parts.push(`The analysis finished in ${seconds}s (${metadata.hostCalls} sb calls).`);
        parts.push(metadata.result === undefined
            ? 'It returned nothing.'
            : `Result:\n${metadata.result}${metadata.resultTruncated ? '\n[Result truncated. Return a smaller summary, or write the full data to a file with sb.writeFile.]' : ''}`);
    } else {
        parts.push(`The analysis failed after ${seconds}s (${metadata.hostCalls} sb calls): ${metadata.error}`);
        parts.push('Fix the code and run it again, or take a different approach.');
    }
    if (metadata.warnings && metadata.warnings.length > 0) {
        parts.push(`Warnings (the result may be incomplete; take them into account or fix the analysis):\n${metadata.warnings.map((warning) => `- ${warning}`).join('\n')}`);
    }
    if (metadata.logs.length > 0) {
        parts.push(`Console output:\n${metadata.logs.join('\n')}`);
    }
    if (metadata.artifacts.length > 0) {
        parts.push([
            'Exported files (listed to the user below the answer; mention them by file name):',
            ...metadata.artifacts.map((artifact) => `- ${artifact.name} (${artifact.mimeType}, ${formatBytes(artifact.size)}, id ${artifact.id})`),
        ].join('\n'));
    }
    return parts.join('\n\n');
};

/**
 * Runs analysis code in the sandbox with the `sb` host API bound to the run.
 */
export const runAnalysis = async (
    input: RunAnalysisInput,
    ctx: RunContext,
    createHost: (onArtifact: (artifact: ArtifactInfo) => void, onWarning: (warning: string) => void) => Record<string, HostFunction> = (onArtifact, onWarning) => createAnalysisHost(ctx, { onArtifact, onWarning }),
): Promise<ToolResult<RunAnalysisMetadata>> => {
    const artifacts = new Map<string, ArtifactInfo>();
    const warnings = new Set<string>();
    const host = createHost(
        (artifact) => artifacts.set(artifact.id, artifact),
        (warning) => {
            if (warnings.size < MAX_WARNINGS) {
                warnings.add(warning);
            }
        },
    );
    // Counts the calls per function, to notice analyses that only read a file.
    const callCounts = new Map<string, number>();
    const result = await runSandbox({
        code: input.code,
        hostFunctions: Object.fromEntries(Object.entries(host).map(([name, fn]): [string, HostFunction] => [name, (args) => {
            callCounts.set(name, (callCounts.get(name) ?? 0) + 1);
            return fn(args);
        }])),
        abortSignal: ctx.abortSignal,
    });
    if (ctx.abortSignal.aborted) {
        throw new Error('Canceled');
    }

    const metadata: RunAnalysisMetadata = {
        description: input.description,
        code: input.code,
        ok: result.ok,
        error: result.error,
        resultPreview: result.result && result.result.length > RESULT_PREVIEW_CHARS ? `${result.result.slice(0, RESULT_PREVIEW_CHARS)}…` : result.result,
        resultTruncated: result.resultTruncated,
        logs: result.logs.slice(0, LOG_PREVIEW_LINES),
        ...(warnings.size > 0 ? { warnings: [...warnings] } : {}),
        hostCalls: result.hostCalls,
        durationMs: result.durationMs,
        artifacts: [...artifacts.values()],
    };
    const logs = result.logsTruncated ? [...result.logs, '[Console output truncated]'] : result.logs;
    const fileReads = callCounts.get('readFile') ?? 0;
    const onlyReadFiles = result.ok && fileReads > 0 && fileReads <= MAX_FILE_READS_HINTED && callCounts.size === 1 && artifacts.size === 0;
    const output = formatAnalysisOutput({ ...metadata, logs, result: result.result });
    return {
        output: onlyReadFiles ? `${output}\n\n${READ_FILE_HINT}` : output,
        metadata,
    };
};

const RUN_ANALYSIS_DESCRIPTION = dedent`
    Runs JavaScript in an isolated sandbox to analyze code at scale: search across many repositories and files, count, group, compare, and export the results as files (CSV, JSON, SVG charts, ...). Use it when a question needs more results than you can read through tool calls, e.g. "count the usages of X per repository", "list every service that sets Y, as a CSV", "chart the number of TODOs per team", or to process an exported file again in a follow-up. Do not use it to read a file or a range of lines: \`read_file\` does that more cheaply.

    The code is the body of an async function: use \`await\` and \`return\` a JSON-serializable value (keep it small: a summary, counts, the top N). Write large or tabular results to a file with \`sb.writeFile\` instead of returning them. \`console.log\` output is returned too. There is no network, file system, \`require\`/\`import\` or timers; only the \`sb\` API below. Limits: ${DEFAULT_SANDBOX_LIMITS.cpuTimeMs / 1000}s of CPU, ${DEFAULT_SANDBOX_LIMITS.wallTimeMs / 60_000} minutes in total, ${DEFAULT_SANDBOX_LIMITS.memoryBytes / 1024 / 1024} MB of memory and ${DEFAULT_SANDBOX_LIMITS.maxHostCalls} sb calls per analysis (up to ${DEFAULT_SANDBOX_LIMITS.hostConcurrency} run in parallel, so use Promise.all for independent calls).

    The sb API (all functions are async; everything is limited to the repositories the user can access and the conversation's search scope):
    - \`sb.search(query, { limit?, regex?, caseSensitive?, ref? })\` → \`[{ repo, path, language, matches: [{ line, text }] }]\`. \`query\` uses the code search syntax: a regular expression (or literal text with \`regex: false\`) combined with filters such as \`repo:<regex>\`, \`file:<regex>\`, \`-file:<regex>\`, \`lang:<language>\`. Matching is case-insensitive unless \`caseSensitive: true\`. Returns at most \`limit\` matches (default ${ANALYSIS_LIMITS.defaultSearchMatches}, max ${ANALYSIS_LIMITS.maxSearchMatches}); an incomplete result is reported in the analysis warnings.
    - Branches, tags and commits: searches cover the default branch unless \`ref\` (or \`rev:<name>\` in the query) names another branch, tag or commit. Repositories where it is indexed are searched in the index; the others are searched live with git, but only when the search is restricted to some repositories (\`repo:\` in the query or the conversation's scope; at most ${env.UNINDEXED_SEARCH_MAX_REPOS} per search). Live searches support content terms (all must appear in the same file), \`-content:\`, \`file:\`, \`-file:\`, \`lang:\` and \`repo:\`, not \`sym:\` or \`or\`. The analysis warnings list the repositories where the revision does not exist or was not searched.
    - \`sb.searchAll(query, { maxMatches?, regex?, caseSensitive?, ref? })\` → \`{ files, complete, matchCount, searchedRepos, truncatedRepos: [{ repo, returned, total }], failedRepos: [{ repo, error }], notSearchedRepos, stoppedEarly? }\`. Like \`sb.search\`, but collects every match across all repositories in scope (searching per batch of repositories when needed), up to \`maxMatches\` (default ${ANALYSIS_LIMITS.defaultSearchAllMatches}, max ${ANALYSIS_LIMITS.maxSearchAllMatches}). Use it for inventories and audits that must be complete, and check \`complete\` before claiming full coverage.
    - \`sb.readFile(repo, path, ref?)\` → \`{ repo, path, language, content }\` (files up to ${ANALYSIS_LIMITS.maxFileBytes / 1024 / 1024} MB).
    - \`sb.listRepos(filter?)\` → \`[{ name, displayName, codeHostType, defaultBranch, isArchived, isFork }]\`.
    - \`sb.findDefinitions(symbol, { repo?, language?, ref? })\` and \`sb.findReferences(symbol, { repo?, language?, ref? })\` → \`[{ repo, path, language, line, text }]\`.
    - \`sb.listBranches(repo, { query?, tagsOnly?, headsOnly?, containsCommit?, limit? })\` → \`[{ name, type: 'branch' | 'tag', commit, date, subject, isDefault, isIndexed }]\`: the default branch first, then newest commit first (limit default 100, max 500). \`query\` is text in the name or a glob such as \`release/*\`; \`containsCommit\` keeps the branches and tags containing a commit.
    - \`sb.listCommits(repo, { query?, author?, since?, until?, path?, ref?, limit? })\` → \`[{ hash, date, authorName, authorEmail, message }]\` (limit default 100, max ${ANALYSIS_LIMITS.maxCommits}; dates like "2024-01-01" or "30 days ago").
    - \`sb.writeFile(name, content)\` → \`{ id, name, mimeType, size }\`. Exports a file the user can download: \`name\` must end in ${Object.keys(ARTIFACT_TYPES).map((ext) => `.${ext}`).join(', ')}; \`content\` is a string (other values are written as JSON). Up to ${MAX_ARTIFACT_BYTES / 1024 / 1024} MB per file and ${MAX_ARTIFACTS_PER_QUESTION} files per answer; writing an existing name replaces it. For charts, write a self-contained SVG (no scripts or external resources).
    - \`sb.readArtifact(idOrName)\` → string: the content of a file exported earlier in this conversation.

    Example:
    \`\`\`js
    const { files, complete, truncatedRepos } = await sb.searchAll('lang:go "context.TODO\\\\("');
    const perRepo = {};
    for (const f of files) perRepo[f.repo] = (perRepo[f.repo] ?? 0) + f.matches.length;
    const rows = Object.entries(perRepo).sort((a, b) => b[1] - a[1]);
    await sb.writeFile('context-todo.csv', 'repo,count\\n' + rows.map(([r, c]) => r + ',' + c).join('\\n'));
    return { complete, truncatedRepos, files: files.length, repos: rows.length, top: rows.slice(0, 10) };
    \`\`\`
`;

export const createRunAnalysisTool = (ctx: RunContext) => {
    const calls = ctx.analysisCalls ?? { count: 0 };
    const maxCalls = ctx.callLimits?.analyses ?? MAX_ANALYSES_PER_RUN;
    const execute = withToolMiddleware<RunAnalysisInput>(
        RUN_ANALYSIS_TOOL_NAME,
        async (input) => {
            if (++calls.count > maxCalls) {
                throw new Error(`At most ${maxCalls} analyses can run per question. Answer with the results you have.`);
            }
            return runAnalysis(input, ctx);
        },
        ctx,
        // Analyses write files: never return a cached result.
        { timeoutMs: DEFAULT_SANDBOX_LIMITS.wallTimeMs + 30_000, cacheable: false },
    );

    return tool({
        title: 'Run analysis',
        description: RUN_ANALYSIS_DESCRIPTION,
        inputSchema: runAnalysisInputSchema,
        execute: async (input) => (await execute(input)) as ToolResult<RunAnalysisMetadata>,
        toModelOutput: ({ output }) => ({
            type: "content",
            value: [{ type: "text", text: output.output }],
        }),
    });
};

export const readArtifact = async (input: ReadArtifactInput, ctx: RunContext): Promise<ToolResult<ReadArtifactMetadata>> => {
    if (!ctx.conversationId) {
        throw new Error('No conversation');
    }
    const artifact = await findConversationArtifact(ctx.conversationId, input.artifact);
    if (!artifact) {
        throw new Error(`No exported file "${input.artifact}" in this conversation`);
    }
    const content = await readArtifactContent(artifact);
    const truncated = content.length > MAX_READ_ARTIFACT_CHARS;
    return {
        output: dedent`
            ${artifact.name} (${artifact.mimeType}, ${formatBytes(artifact.size)}, id ${artifact.id}):
        ` + '\n' + (truncated
            ? `${content.slice(0, MAX_READ_ARTIFACT_CHARS)}\n[Truncated: ${content.length - MAX_READ_ARTIFACT_CHARS} more characters. Process the full file with ${RUN_ANALYSIS_TOOL_NAME} and sb.readArtifact.]`
            : content),
        metadata: { id: artifact.id, name: artifact.name, mimeType: artifact.mimeType, size: artifact.size, truncated },
    };
};

export const createReadArtifactTool = (ctx: RunContext) => {
    const execute = withToolMiddleware<ReadArtifactInput>(
        READ_ARTIFACT_TOOL_NAME,
        (input) => readArtifact(input, ctx),
        ctx,
        // Files can be replaced by later analyses.
        { cacheable: false },
    );
    return tool({
        title: 'Read exported file',
        description: `Reads a file exported earlier in this conversation by ${RUN_ANALYSIS_TOOL_NAME} (by id or file name), e.g. to answer a follow-up about a CSV. Large files are truncated; process them with ${RUN_ANALYSIS_TOOL_NAME} and sb.readArtifact instead.`,
        inputSchema: readArtifactInputSchema,
        execute: async (input) => (await execute(input)) as ToolResult<ReadArtifactMetadata>,
        toModelOutput: ({ output }) => ({
            type: "content",
            value: [{ type: "text", text: output.output }],
        }),
    });
};
