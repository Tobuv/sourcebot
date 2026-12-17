import 'server-only';
import { generateText, stepCountIs, tool, type StopCondition } from "ai";
import _dedent from "dedent";
import { env } from "@sourcebot/shared";
import { Budget } from "../runtime/budget";
import type { RunContext, RunModel } from "../runtime/context";
import { ContextTracker } from "../runtime/contextTracker";
import { SourceLedger } from "../runtime/ledger";
import { COMPACTION_TARGET_RATIO, compactToolResults, estimateTokens } from "../runtime/prepareStep";
import { createReadOnlyCodeTools } from "../runtime/tools";
import { buildReportSchema, getItemRef, toItemReport, type FanoutBatchSpec, type ReportInput } from "./items";
import type { FanoutItemReport } from "./types";

const dedent = _dedent.withOptions({ alignValues: true });

export const SUBMIT_RESULT_TOOL_NAME = 'submit_result';
/** Time limit of one item's sub-agent. */
export const FANOUT_ITEM_TIMEOUT_MS = 5 * 60 * 1000;
const ITEM_KEEP_RECENT_MESSAGES = 4;

export type FanoutItemRun = {
    /** Undefined when the sub-agent did not report a result. */
    report?: FanoutItemReport;
    /** Set when the sub-agent failed (e.g. a model error); usage is still reported. */
    error?: unknown;
    /** Whether the sub-agent was stopped at its time limit. */
    timedOut?: boolean;
    steps: number;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    durationMs: number;
};

const buildItemPrompt = (spec: FanoutBatchSpec, repo: string | undefined, ref: string | undefined) => dedent`
    You are a sub-agent that handles ONE item of a batch for another agent, which runs the same task on many items and then compares the results. Work only on your item, and report a precise, evidence-based result.

    <task>
    ${spec.task}
    </task>

    ${spec.tools === 'repository'
        ? `Repository: ${repo}${ref ? `, at ${ref}` : ''}. You can only search and read this repository (read-only). Always set \`repo\` to it in \`grep\`.${ref ? ` The tools search and read ${ref} (a branch, tag or commit) when you don't pass \`ref\`.` : ''}`
        : 'You have no code tools: work only from the details of the item.'}

    How to work:
    ${spec.tools === 'repository' ? dedent`
        1. Find the relevant code with \`grep\`, \`glob\` and \`find_symbol_definitions\` / \`find_symbol_references\`, then read the exact lines with \`read_file\` (with a line range). Make independent calls in the same step.
        2. Base every field on code you have read; never guess or assume what the code probably does.` : dedent`
        1. Read the details of the item carefully.
        2. Base every field on the details; never guess.`}
    3. If what the task looks for does not exist in this item, report the outcome "not_found". If the code does not allow a confident answer, report "unclear" and explain why in the notes.
    4. You have at most ${spec.maxStepsPerItem} steps. Finish by calling \`${SUBMIT_RESULT_TOOL_NAME}\` exactly once${spec.tools === 'repository' ? ', with the evidence: the files and line ranges you read that support your answer (paths relative to the repository root)' : ''}.
`;

/**
 * Runs the sub-agent of one fan_out item: the batch's fast model, read-only
 * tools limited to the item's repository (or no tools), and a structured
 * result whose evidence is checked against the files the sub-agent saw.
 * Must run as the user who asked the question (`runAsUser`).
 */
export const runFanoutItem = async ({
    spec,
    item,
    model,
    identity,
    abortSignal,
}: {
    spec: FanoutBatchSpec;
    item: { key: string, repo?: string, input: Record<string, unknown> };
    model: RunModel;
    identity: Pick<RunContext, 'questionId' | 'conversationId' | 'userId' | 'orgId'>;
    abortSignal: AbortSignal;
}): Promise<FanoutItemRun> => {
    const budget = new Budget({
        maxSteps: spec.maxStepsPerItem,
        maxTokens: env.DEEPSEARCH_FANOUT_ITEM_MAX_TOKENS,
        maxDurationMs: FANOUT_ITEM_TIMEOUT_MS,
        answerThreshold: env.DEEPSEARCH_ANSWER_PHASE_THRESHOLD,
    });
    const timeout = AbortSignal.timeout(FANOUT_ITEM_TIMEOUT_MS);
    const ref = spec.tools === 'repository' ? getItemRef(item.input, spec.ref) : undefined;
    const ctx: RunContext = {
        ...identity,
        scopeRepos: item.repo ? [item.repo] : [],
        models: { main: model, fast: model },
        abortSignal: AbortSignal.any([abortSignal, timeout]),
        budget,
        ledger: new SourceLedger(),
        toolCache: new Map(),
        subagentCalls: { count: 0 },
        contextTracker: new ContextTracker(),
        ...(ref ? { defaultRef: ref } : {}),
    };

    let submitted: ReportInput | undefined;
    const reportSchema = buildReportSchema(spec.outputFields);
    const tools = {
        ...(spec.tools === 'repository' ? createReadOnlyCodeTools(ctx) : {}),
        [SUBMIT_RESULT_TOOL_NAME]: tool({
            description: 'Report the result for your item. Call this exactly once, as your last step.',
            inputSchema: reportSchema,
            execute: async (input) => {
                submitted = input;
                return 'Reported.';
            },
        }),
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const reported: StopCondition<any> = () => submitted !== undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const budgetExhausted: StopCondition<any> = () => budget.exhausted;
    const compactionThreshold = env.DEEPSEARCH_CONTEXT_COMPACTION_TOKENS;
    const startedAt = Date.now();

    let error: unknown;
    try {
        await generateText({
            model: model.model,
            providerOptions: model.providerOptions,
            temperature: model.temperature,
            system: buildItemPrompt(spec, item.repo, ref),
            prompt: `The item:\n${JSON.stringify(item.input, null, 2)}`,
            tools,
            stopWhen: [reported, stepCountIs(spec.maxStepsPerItem), budgetExhausted],
            prepareStep: ({ stepNumber, messages }) => ({
                ...(estimateTokens(messages) > compactionThreshold
                    ? {
                        messages: compactToolResults(messages, {
                            keepRecent: ITEM_KEEP_RECENT_MESSAGES,
                            targetTokens: Math.floor(compactionThreshold * COMPACTION_TARGET_RATIO),
                        }, (toolCallId) => ctx.contextTracker.markCompacted([toolCallId])),
                    }
                    : {}),
                // Without tools, and at the end of the budget, the sub-agent must report.
                ...((spec.tools === 'none' || budget.mustAnswer || stepNumber >= spec.maxStepsPerItem - 1)
                    ? { toolChoice: { type: 'tool' as const, toolName: SUBMIT_RESULT_TOOL_NAME } }
                    : {}),
            }),
            onStepFinish: (step) => {
                budget.recordStep();
                budget.recordUsage(step.usage, model.key);
            },
            abortSignal: ctx.abortSignal,
        });
    } catch (caught) {
        error = caught;
    }

    const usage = budget.usage;
    return {
        ...(error !== undefined ? { error, timedOut: timeout.aborted && !abortSignal.aborted } : {}),
        report: submitted
            ? toItemReport(submitted, (path) => item.repo !== undefined && ctx.ledger.hasFile(item.repo, path))
            : undefined,
        steps: usage.steps,
        inputTokens: usage.inputTokens,
        cachedInputTokens: usage.cachedInputTokens,
        outputTokens: usage.outputTokens,
        durationMs: Date.now() - startedAt,
    };
};
