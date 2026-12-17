import 'server-only';
import _dedent from "dedent";
import { generateText, hasToolCall, stepCountIs, tool, type StopCondition } from "ai";
import { z } from "zod";
import type { ToolResult } from "@/features/tools/types";
import {
    CODE_FINDER_TOOL_NAME,
    CodeFinderInput,
    codeFinderInputSchema,
    CodeFinderMetadata,
    CodeLocation,
    codeLocationSchema,
} from "../codeFinder/types";
import { createChildContext, type RunContext } from "./context";
import { createReadOnlyCodeTools } from "./tools";
import { env } from "@sourcebot/shared";
import { withToolMiddleware } from "./toolMiddleware";
import { COMPACTION_TARGET_RATIO, compactToolResults, estimateTokens } from "./prepareStep";

const dedent = _dedent.withOptions({ alignValues: true });

/** Share of the parent's remaining budget a code_finder call may use. */
export const CODE_FINDER_BUDGET_SHARE = 0.25;
/** Maximum number of tool-using steps of a code_finder call. */
export const CODE_FINDER_MAX_STEPS = 15;
/** Maximum number of code_finder calls per question. */
export const CODE_FINDER_MAX_CALLS = 10;
const CODE_FINDER_TIMEOUT_MS = 5 * 60 * 1000;
/** Most recent messages of the sub-agent that are never compacted. */
const CODE_FINDER_KEEP_RECENT_MESSAGES = 4;

const REPORT_TOOL_NAME = 'report_findings';

const reportSchema = z.object({
    summary: z.string().describe("A short summary (a few sentences) of what you found and how the pieces fit together. Mention anything you could not find."),
    locations: z.array(codeLocationSchema).max(30).describe("The most relevant code locations, most important first."),
});
type Report = z.infer<typeof reportSchema>;

const buildCodeFinderPrompt = ({ repo, revision }: CodeFinderInput) => dedent`
    You are Code Finder, a sub-agent that locates code in a single repository for another agent. You do not answer questions or explain code at length: your job is to find the exact files and line ranges that matter, quickly and precisely.

    Repository: ${repo}
    ${revision ? `Revision: ${revision}. The tools search and read this branch, tag or commit when you don't pass \`ref\`; if it does not exist, report that instead of searching another revision.` : 'Revision: the default branch.'}

    How to work:
    1. Start with precise searches: symbol definitions, exact identifiers, strings or paths. Use \`grep\` (always with \`repo\` set to the repository above), \`glob\` for file names, and \`find_symbol_definitions\` / \`find_symbol_references\` to follow code.
    2. Read only the parts of files you need to confirm a location (\`read_file\` with a line range when possible).
    3. Stop as soon as you have found what was asked. You have at most ${CODE_FINDER_MAX_STEPS} steps.
    4. Finish by calling \`${REPORT_TOOL_NAME}\` exactly once with a short summary and the relevant locations (paths relative to the repository root, with line ranges when you know them). Only report files you have actually seen in tool results.
`;

/** Formats a code_finder result for the calling agent. */
export const formatCodeFinderOutput = (metadata: Pick<CodeFinderMetadata, 'repo' | 'revision' | 'summary' | 'locations' | 'incomplete'>) => {
    const lines = [metadata.summary.trim() || 'No summary was provided.'];
    const revision = metadata.revision?.trim() || undefined;
    const repoAtRevision = revision ? `${metadata.repo}@${revision}` : metadata.repo;
    if (metadata.locations.length > 0) {
        lines.push('', `Locations${revision ? ` (at ${revision})` : ''}:`);
        for (const location of metadata.locations) {
            const range = location.startLine ? `:${location.startLine}${location.endLine && location.endLine !== location.startLine ? `-${location.endLine}` : ''}` : '';
            lines.push(`- ${repoAtRevision}::${location.path}${range} — ${location.reason}${location.verified ? '' : ' (not verified: the file was not seen in tool results)'}`);
        }
    } else {
        lines.push('', 'No locations were found.');
    }
    if (metadata.incomplete) {
        lines.push('', 'Note: the search ran out of budget, so the result may be incomplete.');
    }
    lines.push('', revision
        ? `Read the files (with \`ref\` set to "${revision}") before citing them in the answer.`
        : 'Read the files before citing them in the answer.');
    return lines.join('\n');
};

/** Extracts the report from the sub-agent's steps, falling back to its final text. */
export const extractReport = (steps: { toolCalls: { toolName: string, input: unknown }[] }[], text: string): { report: Report, reported: boolean } => {
    for (const step of [...steps].reverse()) {
        const call = step.toolCalls.find((toolCall) => toolCall.toolName === REPORT_TOOL_NAME);
        if (call) {
            const parsed = reportSchema.safeParse(call.input);
            if (parsed.success) {
                return { report: parsed.data, reported: true };
            }
        }
    }
    return { report: { summary: text, locations: [] }, reported: false };
};

/**
 * Runs the code_finder sub-agent: the fast model with read-only tools,
 * limited to one repository and to a share of the parent's budget. Its
 * sources and token usage are merged into the parent run.
 */
export const runCodeFinder = async (input: CodeFinderInput, ctx: RunContext): Promise<ToolResult<CodeFinderMetadata>> => {
    const maxCalls = ctx.callLimits?.codeFinder ?? CODE_FINDER_MAX_CALLS;
    if (ctx.subagentCalls.count >= maxCalls) {
        throw new Error(`code_finder can be called at most ${maxCalls} times per question. Use the other tools directly.`);
    }
    ctx.subagentCalls.count += 1;

    // Stops the sub-agent (and its tools) on cancellation or after its time limit.
    const abortSignal = AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(CODE_FINDER_TIMEOUT_MS)]);
    const revision = input.revision?.trim() || undefined;
    const child: RunContext = {
        ...createChildContext(ctx, CODE_FINDER_BUDGET_SHARE, { maxSteps: CODE_FINDER_MAX_STEPS }),
        // The sub-agent only searches the requested repository, at the requested revision.
        scopeRepos: [input.repo],
        defaultRef: revision ?? ctx.defaultRef,
        abortSignal,
    };
    const fast = ctx.models.fast;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const budgetExhausted: StopCondition<any> = () => child.budget.exhausted;

    try {
        const result = await generateText({
            model: fast.model,
            providerOptions: fast.providerOptions,
            temperature: fast.temperature,
            system: buildCodeFinderPrompt(input),
            prompt: input.query,
            tools: {
                ...createReadOnlyCodeTools(child),
                [REPORT_TOOL_NAME]: tool({
                    description: 'Report the locations you found. Call this exactly once, as your last step.',
                    inputSchema: reportSchema,
                    execute: async () => 'Reported.',
                }),
            },
            stopWhen: [hasToolCall(REPORT_TOOL_NAME), stepCountIs(CODE_FINDER_MAX_STEPS), budgetExhausted],
            prepareStep: ({ stepNumber, messages }) => ({
                // Keep the sub-agent's context small, like the main agent's.
                ...(estimateTokens(messages) > env.DEEPSEARCH_CONTEXT_COMPACTION_TOKENS
                    ? {
                        messages: compactToolResults(messages, {
                            keepRecent: CODE_FINDER_KEEP_RECENT_MESSAGES,
                            targetTokens: Math.floor(env.DEEPSEARCH_CONTEXT_COMPACTION_TOKENS * COMPACTION_TARGET_RATIO),
                        }, (toolCallId) => child.contextTracker.markCompacted([toolCallId])),
                    }
                    : {}),
                // Near the end of the budget, the sub-agent must report what it has.
                ...((child.budget.mustAnswer || stepNumber >= CODE_FINDER_MAX_STEPS - 1)
                    ? { toolChoice: { type: 'tool' as const, toolName: REPORT_TOOL_NAME } }
                    : {}),
            }),
            onStepFinish: (step) => {
                child.budget.recordStep();
                child.budget.recordUsage(step.usage, fast.key);
            },
            abortSignal,
        });

        const { report, reported } = extractReport(result.steps, result.text);
        const locations: CodeLocation[] = report.locations.map((location) => ({
            ...location,
            path: location.path.replace(/^\/+/, ''),
            verified: child.ledger.hasFile(input.repo, location.path.replace(/^\/+/, '')),
        }));
        const metadata: CodeFinderMetadata = {
            query: input.query,
            repo: input.repo,
            revision: input.revision,
            summary: report.summary,
            locations,
            incomplete: !reported,
            steps: child.budget.usage.steps,
            searches: child.ledger.entries.filter((entry) => entry.type === 'search').length,
            filesRead: child.ledger.fileEntries.length,
            inputTokens: child.budget.usage.inputTokens,
            outputTokens: child.budget.usage.outputTokens,
        };
        return { output: formatCodeFinderOutput(metadata), metadata };
    } finally {
        // Whatever happened, what the sub-agent looked at and spent counts towards the run.
        ctx.ledger.merge(child.ledger);
        ctx.budget.mergeUsage(child.budget);
    }
};

/** The code_finder tool of the main agent. */
export const createCodeFinderTool = (ctx: RunContext) => {
    const execute = withToolMiddleware<CodeFinderInput>(
        CODE_FINDER_TOOL_NAME,
        (input) => runCodeFinder(input, ctx),
        ctx,
        // The sub-agent enforces its own time limit; this is a backstop.
        { timeoutMs: CODE_FINDER_TIMEOUT_MS + 30_000 },
    );

    return tool({
        title: 'Code finder',
        description: dedent`
            Delegates locating code in ONE repository to a fast sub-agent, which searches and reads files on its own and returns a short summary with the relevant file locations (paths and line ranges).
            Use it when you need to find where something is implemented, defined, configured or used in a repository and expect several searches to be needed, so that your own context stays focused. Do not use it for simple lookups that a single grep or find_symbol_definitions call answers, and do not use it to explain code: read the returned locations yourself before citing them.
            You can call it for several repositories in parallel.
        `,
        inputSchema: codeFinderInputSchema,
        execute: async (input) => (await execute(input)) as ToolResult<CodeFinderMetadata>,
        toModelOutput: ({ output }) => ({
            type: "content",
            value: [{ type: "text", text: output.output }],
        }),
    });
};
