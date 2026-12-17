import 'server-only';
import { Prisma, type DeepSearchFanoutBatch } from "@sourcebot/db";
import { env } from "@sourcebot/shared";
import { tool } from "ai";
import _dedent from "dedent";
import { z } from "zod";
import { getAuthContext } from "@/middleware/withAuth";
import { isServiceError } from "@/lib/utils";
import { __unsafePrisma } from "@/prisma";
import type { ToolResult } from "@/features/tools/types";
import { isRevisionNameValid, resolveRepoRef } from "@/features/git/resolveRef";
import { mapWithConcurrency } from "@/features/search/unindexed/refSearch";
import { findConversationArtifact, readArtifactContent } from "../artifacts/artifacts.server";
import type { ArtifactInfo } from "../artifacts/types";
import { countBatches, createFanoutBatch, findBatch, getReviewStats, hasActiveBatch } from "../fanout/batch.server";
import {
    formatBatchResultForAgent,
    getItemRef,
    getResultStats,
    listSome,
    MAX_INLINE_RESULTS,
    normalizeItems,
    parseItemsFile,
    selectPilotIndices,
    type FanoutBatchSpec,
    type NormalizedItem,
} from "../fanout/items";
import { getBatchSpec, toResultRow } from "../fanout/summary.server";
import {
    DEFAULT_STEPS_PER_ITEM,
    FAN_OUT_TOOL_NAME,
    fanOutInputSchema,
    PILOT_ITEMS,
    type FanOutInput,
    type FanOutMetadata,
    type FanoutDecision,
} from "../fanout/types";
import type { RunContext } from "./context";
import type { PausingTool, PausingToolOutcome } from "./pause";
import type { PendingToolCall } from "./resume";

const dedent = _dedent.withOptions({ alignValues: true });

const getDescription = () => dedent`
    Runs the same task on each item of a list (e.g. every repository that implements something) with one sub-agent per item, in parallel and in the background. Each sub-agent can only read its item's repository (read-only) and reports the output fields you define, with evidence (the files and lines it read). The results are exported as CSV and JSON files; you get statistics, and the results themselves for up to ${MAX_INLINE_RESULTS} items.

    Use it when each of many items needs its own judgment from reading code, e.g. "how does each of these 120 repositories compute GMV" or "which of these services check the token expiry, and how". Do not use it to count or list matches: \`run_analysis\` with \`sb.searchAll\` does that faster. Typically: build the list of items first (e.g. a run_analysis that finds the candidate repositories and files and writes them to a CSV with sb.writeFile), call fan_out with \`itemsFile\`, then compare and aggregate the results with run_analysis.

    How it runs:
    - Once the batches of a question have more than ${env.DEEPSEARCH_FANOUT_APPROVAL_THRESHOLD} items in total, the user reviews the work before it runs in full: a batch first runs a pilot of ${PILOT_ITEMS} items, and the user decides, from the pilot results and an estimate of the cost, to run the rest, to adjust (you then get their comment and can call fan_out again) or not to run it. This review is expected: it is how the user keeps control of large batches.
    - Put all the items of a task in ONE batch. Splitting a list into several batches does not skip the review (it counts the items of all batches); it only asks the user more often.
    - Your research is paused while the batch runs, which can take from minutes to hours. Run one batch at a time.
    - Write the task for someone who has not seen this conversation: what to find, how to judge it, how to handle edge cases. Prefer output fields with fixed \`values\` for verdicts, so that the results can be compared.
`;

const toolError = (errorText: string): PausingToolOutcome => ({ type: 'error', errorText });

const isUniqueConstraintError = (error: unknown) =>
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

/** Checks that the items' repositories exist, are visible to the user and are in the conversation's scope. */
const checkItemRepos = async (items: NormalizedItem[], ctx: RunContext): Promise<string | undefined> => {
    const repos = [...new Set(items.map((item) => item.repo).filter((repo): repo is string => repo !== undefined))];
    if (ctx.scopeRepos.length > 0) {
        const scope = new Set(ctx.scopeRepos);
        const outside = repos.filter((repo) => !scope.has(repo));
        if (outside.length > 0) {
            return `These repositories are outside the conversation's scope: ${listSome(outside)}. Only repositories in scope can be used.`;
        }
    }
    const authContext = await getAuthContext();
    if (isServiceError(authContext)) {
        return 'The repositories could not be checked.';
    }
    const found = await authContext.prisma.repo.findMany({
        where: { orgId: ctx.orgId, name: { in: repos } },
        select: { name: true },
    });
    const known = new Set(found.map((repo) => repo.name));
    const unknown = repos.filter((repo) => !known.has(repo));
    if (unknown.length > 0) {
        return `Unknown repositories (or not accessible): ${listSome(unknown)}. Use the exact names returned by list_repos, with the host prefix.`;
    }
    return undefined;
};

/** Checks that the revisions the items' sub-agents work on are valid and exist in their repositories. */
const checkItemRefs = async (items: NormalizedItem[], batchRef: string | undefined, ctx: RunContext): Promise<string | undefined> => {
    const pairs = new Map<string, { repo: string, ref: string }>();
    for (const item of items) {
        const ref = getItemRef(item.input, batchRef);
        if (!ref || !item.repo) {
            continue;
        }
        if (!isRevisionNameValid(ref)) {
            return `Invalid ref "${ref}" (item ${item.key}): give a branch, tag or commit name.`;
        }
        pairs.set(`${item.repo}\0${ref}`, { repo: item.repo, ref });
    }
    if (pairs.size === 0) {
        return undefined;
    }
    const authContext = await getAuthContext();
    if (isServiceError(authContext)) {
        return 'The revisions could not be checked.';
    }
    const repos = await authContext.prisma.repo.findMany({
        where: { orgId: ctx.orgId, name: { in: [...new Set([...pairs.values()].map((pair) => pair.repo))] } },
    });
    const byName = new Map(repos.map((repo) => [repo.name, repo]));
    const missing: string[] = [];
    await mapWithConcurrency([...pairs.values()], 8, async ({ repo, ref }) => {
        const row = byName.get(repo);
        if (row && (await resolveRepoRef(row, ref)).kind === 'missing') {
            missing.push(`${repo}@${ref}`);
        }
    });
    if (missing.length > 0) {
        return `These revisions do not exist: ${listSome(missing.sort())}. Use list_branches to find the exact branch and tag names.`;
    }
    return undefined;
};

const loadItems = async (input: FanOutInput, ctx: RunContext): Promise<{ items: Record<string, unknown>[] } | { error: string }> => {
    if (!input.itemsFile) {
        return { items: (input.items ?? []) as Record<string, unknown>[] };
    }
    const artifact = ctx.conversationId ? await findConversationArtifact(ctx.conversationId, input.itemsFile) : null;
    if (!artifact) {
        return { error: `No file "${input.itemsFile}" was exported in this conversation. Write the items to a file with run_analysis (sb.writeFile) first.` };
    }
    return parseItemsFile(artifact.name, await readArtifactContent(artifact));
};

/** Validates a new fan_out call and starts its batch. */
const startBatch = async (call: PendingToolCall, ctx: RunContext): Promise<PausingToolOutcome> => {
    const parsed = fanOutInputSchema.safeParse(call.input);
    if (!parsed.success) {
        return toolError(`Invalid input: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ')}`);
    }
    const input = parsed.data;
    if ((input.items === undefined) === (input.itemsFile === undefined)) {
        return toolError('Give either `items` or `itemsFile`.');
    }
    if (await hasActiveBatch(ctx.questionId)) {
        return toolError('Another batch of this question is still running. Run one batch at a time.');
    }

    const loaded = await loadItems(input, ctx);
    if ('error' in loaded) {
        return toolError(loaded.error);
    }
    const tools = input.tools ?? 'repository';
    const normalized = normalizeItems(loaded.items, { requireRepo: tools === 'repository', maxItems: env.DEEPSEARCH_FANOUT_MAX_ITEMS });
    if ('error' in normalized) {
        return toolError(normalized.error);
    }
    const batchRef = input.ref?.trim() || undefined;
    if (tools === 'repository') {
        const repoError = await checkItemRepos(normalized.items, ctx) ?? await checkItemRefs(normalized.items, batchRef, ctx);
        if (repoError) {
            return toolError(repoError);
        }
    }

    // The user reviews the work once the question's batches would run more
    // than the threshold without review. A large batch runs a pilot first;
    // a small one (whose pilot would be all of it) waits before it runs.
    const review = await getReviewStats(ctx.questionId);
    const count = normalized.items.length;
    const needsReview = review.unreviewedItems + count > env.DEEPSEARCH_FANOUT_APPROVAL_THRESHOLD;
    const approveFirst = needsReview && count <= PILOT_ITEMS;
    const spec: FanoutBatchSpec = {
        number: (await countBatches(ctx.questionId)) + 1,
        task: input.task,
        outputFields: input.outputFields,
        tools,
        maxStepsPerItem: input.maxStepsPerItem ?? DEFAULT_STEPS_PER_ITEM,
        pilotIndices: needsReview && !approveFirst ? selectPilotIndices(count, PILOT_ITEMS) : [],
        ...(approveFirst ? { approveFirst: true, previousItems: review.finishedItems } : {}),
        modelKey: ctx.models.fast.key,
        ...(batchRef && tools === 'repository' ? { ref: batchRef } : {}),
    };
    try {
        await createFanoutBatch({
            questionId: ctx.questionId,
            toolCallId: call.toolCallId,
            description: input.description,
            spec,
            items: normalized.items,
            pricing: ctx.models.fast.pricing,
        });
    } catch (error) {
        // The call was settled twice at the same time: the batch exists.
        if (!isUniqueConstraintError(error)) {
            throw error;
        }
    }
    // Recorded now, not when the batch ends: the pilot's results are shown
    // (e.g. to viewers of a shared conversation) while the batch waits.
    recordBatchSources(ctx, {
        query: getBatchQuery(input.description, spec.number),
        count: normalized.items.length,
        repos: normalized.items.map((item) => item.repo),
    });
    return { type: 'wait', state: approveFirst ? 'AWAITING_APPROVAL' : 'WAITING' };
};

const getBatchQuery = (description: string, number: number) => `${description} (batch ${number})`;

/**
 * Records a batch as a source. Its results come from the items'
 * repositories, so viewers of a shared conversation need access to them.
 */
const recordBatchSources = (ctx: RunContext, { query, count, repos }: { query: string, count: number, repos: (string | undefined)[] }) => {
    const recorded = ctx.ledger.entries.some((entry) => entry.type === 'search' && entry.tool === FAN_OUT_TOOL_NAME && entry.query === query);
    if (recorded) {
        return;
    }
    const resultRepos = [...new Set(repos.filter((repo): repo is string => repo !== undefined))];
    ctx.ledger.addSearch({
        tool: FAN_OUT_TOOL_NAME,
        query,
        resultCount: count,
        ...(resultRepos.length > 0 ? { resultRepos } : {}),
    });
};

/** The result of a batch that ended, for the agent and the UI. */
const getBatchResult = async (batch: DeepSearchFanoutBatch, ctx: RunContext): Promise<ToolResult<FanOutMetadata>> => {
    const spec = getBatchSpec(batch);
    const [items, artifacts] = await Promise.all([
        __unsafePrisma.deepSearchFanoutItem.findMany({ where: { batchId: batch.id }, orderBy: { index: 'asc' } }),
        __unsafePrisma.deepSearchArtifact.findMany({ where: { id: { in: batch.artifactIds } }, orderBy: { name: 'asc' } }),
    ]);
    const rows = items.map(toResultRow);
    const stats = getResultStats(rows);
    const decision = (batch.decision ?? undefined) as FanoutDecision | undefined;
    const artifactInfos: ArtifactInfo[] = artifacts.map(({ id, name, mimeType, size }) => ({ id, name, mimeType, size }));

    // Normally recorded when the batch started (kept for batches of runs that
    // were interrupted before the record was saved).
    recordBatchSources(ctx, {
        query: getBatchQuery(batch.description, spec.number),
        count: rows.length,
        repos: rows.map((row) => row.repo),
    });

    return {
        output: formatBatchResultForAgent({
            description: batch.description,
            state: batch.state,
            decision,
            rows,
            outputFields: spec.outputFields,
            artifacts: artifactInfos,
            timedOut: spec.timedOut,
            ref: spec.ref,
        }),
        metadata: {
            batchId: batch.id,
            description: batch.description,
            state: batch.state,
            totalItems: batch.totalItems,
            doneItems: stats.done,
            failedItems: stats.failed,
            skippedItems: stats.skipped,
            outcomes: stats.outcomes,
            unverifiedEvidence: stats.unverifiedEvidence,
            ...(decision ? { decision } : {}),
            artifacts: artifactInfos,
            inputTokens: batch.inputTokens,
            cachedInputTokens: batch.cachedInputTokens,
            outputTokens: batch.outputTokens,
            ...(batch.startedAt && batch.finishedAt ? { durationMs: batch.finishedAt.getTime() - batch.startedAt.getTime() } : {}),
        },
    };
};

/**
 * The fan_out tool of the main agent (deep mode). It has no `execute`: a call
 * ends the agent's stream, the run pauses while the batch runs in the
 * background (see `PausingTool`) and continues with the batch's result.
 */
export const createFanOutTool = (ctx: RunContext) => {
    const definition = tool<FanOutInput, ToolResult<FanOutMetadata>>({
        title: 'Fan out',
        description: getDescription(),
        inputSchema: fanOutInputSchema,
        // The result is set when the run resumes; this only types it.
        outputSchema: z.custom<ToolResult<FanOutMetadata>>(),
        toModelOutput: ({ output }) => ({
            type: 'content',
            value: [{ type: 'text', text: output.output }],
        }),
    });

    const pausing: PausingTool = {
        settle: async (call) => {
            const batch = await findBatch(ctx.questionId, call.toolCallId);
            if (!batch) {
                return startBatch(call, ctx);
            }
            switch (batch.state) {
                case 'PILOT':
                case 'RUNNING':
                    return { type: 'wait', state: 'WAITING' };
                case 'AWAITING_APPROVAL':
                    return { type: 'wait', state: 'AWAITING_APPROVAL' };
                default:
                    return { type: 'output', output: await getBatchResult(batch, ctx) };
            }
        },
    };

    return { tool: definition, pausing };
};
