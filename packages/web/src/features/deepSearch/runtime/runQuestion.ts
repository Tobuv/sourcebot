import 'server-only';
import { Prisma } from "@sourcebot/db";
import { createLogger, env } from "@sourcebot/shared";
import { readUIMessageStream, StopCondition, streamText, Tool, UIMessageChunk } from "ai";
import { __unsafePrisma } from "@/prisma";
import { getAuthContext, runAsUser } from "@/middleware/withAuth";
import { isServiceError } from "@/lib/utils";
import { getFileSource } from "@/features/git";
import { createLoadSkillTool, LOAD_SKILL_TOOL_NAME } from "@/features/skills/loadSkillTool";
import { connectMcpServers, getConfiguredMcpServers } from "@/features/agentKit/mcpConnectors/mcpConnectors.server";
import { createSystemMessage, getPromptCacheStrategy } from "@/features/agentKit/promptCaching";
import type { SearchScope } from "@/features/deepSearch/message/types";
import { DEEPSEARCH_AGENT_SOURCE } from "../constants";
import type { DeepSearchErrorCode, DeepSearchMessage, LedgerEntry, Mention } from "../types";
import { estimateCost, type UsageByModel } from "../cost";
import { Budget } from "./budget";
import type { RunContext } from "./context";
import { getLatestSnapshot, getRunProgress, SnapshotPublisher } from "./events";
import { pauseQuestion, type PausingTool, resumeQuestion, setPausedState, settlePendingCalls } from "./pause";
import { applyToolCallResults, countToolCalls, findPendingToolCalls, prepareResumedMessage, toResumeModelMessages } from "./resume";
import { getRunLimits } from "./runLimits";
import { finalizeQuestion } from "./finalize";
import { SourceLedger } from "./ledger";
import { resolveRunModels, estimateRunCost, getModelPricing, type ResolvedRunModels } from "./models";
import { createDeepSearchPrepareStep } from "./prepareStep";
import { buildConversationMessages, buildSystemPrompt, PreviousTurn, ResolvedFile } from "./promptBuilder";
import { createCodeTools } from "./tools";
import { CODE_FINDER_MAX_CALLS, createCodeFinderTool } from "./codeFinder";
import { loadAgentContext } from "../guidance/context.server";
import { findInvokedSkills } from "../skills/catalog";
import { CODE_FINDER_TOOL_NAME } from "../codeFinder/types";
import { READ_CONVERSATION_TOOL_NAME } from "../conversationReader/types";
import { createReadConversationTool } from "./readConversation";
import { READ_ARTIFACT_TOOL_NAME, RUN_ANALYSIS_TOOL_NAME } from "../analysis/types";
import { createReadArtifactTool, createRunAnalysisTool, MAX_ANALYSES_PER_RUN } from "./runAnalysis";
import { describeModelError, isTruncatedStep, TRUNCATED_STREAM_MESSAGE } from "./errors";
import { truncateTitle } from "./answer";
import { ContextTracker } from "./contextTracker";
import { createFanOutTool } from "./fanOut";
import { FAN_OUT_TOOL_NAME } from "../fanout/types";
import { cancelFanoutBatches } from "../fanout/batch.server";
import { getFanoutUsage } from "../fanout/summary.server";

const logger = createLogger('deepsearch-runtime');

/** How often a running question records that it is alive; see `recoverInterruptedQuestions`. */
export const RUN_HEARTBEAT_INTERVAL_MS = 20_000;
/** A resumed run gets at least this much time, so that it can still write an answer. */
const MIN_RUN_SEGMENT_MS = 2 * 60 * 1000;

export class DeepSearchRunError extends Error {
    constructor(public readonly code: DeepSearchErrorCode, message: string) {
        super(message);
    }
}

/**
 * Expands the conversation's search scopes into the list of repository names.
 */
const expandSearchScopes = async (scopes: SearchScope[], orgId: number): Promise<string[]> => {
    const { prisma } = await requireAuthContext();
    const repos = await Promise.all(scopes.map(async (scope) => {
        if (scope.type === 'repo') {
            return [scope.value];
        }
        const reposet = await prisma.searchContext.findFirst({
            where: { orgId, name: scope.value },
            include: { repos: true },
        });
        return reposet ? reposet.repos.map((repo) => repo.name) : [];
    }));
    return [...new Set(repos.flat())];
};

const requireAuthContext = async () => {
    const authContext = await getAuthContext();
    if (isServiceError(authContext) || !authContext.user) {
        throw new DeepSearchRunError('ERROR_INTERNAL', 'The user who asked the question no longer exists.');
    }
    return { ...authContext, user: authContext.user };
};

const resolveMentionedFiles = async (mentions: Mention[]): Promise<ResolvedFile[]> => {
    const files = await Promise.all(mentions
        .filter((mention) => mention.type === 'file')
        .map(async (mention) => {
            const fileSource = await getFileSource({
                path: mention.path,
                repo: mention.repo,
                ref: mention.revision,
            }, { source: DEEPSEARCH_AGENT_SOURCE });
            if (isServiceError(fileSource)) {
                logger.warn(`Failed to read mentioned file ${mention.repo}/${mention.path}: ${fileSource.message}`);
                return undefined;
            }
            return {
                path: fileSource.path,
                source: fileSource.source,
                repo: fileSource.repo,
                language: fileSource.language,
                revision: mention.revision ?? 'HEAD',
            };
        }));
    return files.filter((file) => file !== undefined);
};

/** Adds the ledger's files as `data-source` parts so the UI can resolve references. */
export const withSourceParts = (message: DeepSearchMessage, ledger: SourceLedger): DeepSearchMessage => ({
    ...message,
    parts: [
        ...message.parts.filter((part) => part.type !== 'data-source'),
        ...ledger.fileEntries.map((file) => ({
            type: 'data-source' as const,
            data: { type: 'file' as const, repo: file.repo, path: file.path, revision: file.revision, name: file.name },
        })),
    ],
});

/** Usage metadata shown in the details of a question, whether it succeeded or not. */
const getRunMetadata = (budget: Budget, models: ResolvedRunModels, searchScopes: SearchScope[], subtaskUsage: UsageByModel = {}) => {
    const subtaskTokens = Object.values(subtaskUsage).reduce((sum, usage) => sum + usage.inputTokens + usage.outputTokens, 0);
    return {
        modelName: models.main.displayName,
        totalInputTokens: budget.usage.inputTokens,
        totalOutputTokens: budget.usage.outputTokens,
        totalTokens: budget.usage.totalTokens,
        totalCacheReadTokens: budget.usage.cachedInputTokens,
        estimatedCost: estimateRunCost(budget, models).amounts,
        totalResponseTimeMs: budget.usage.durationMs,
        selectedSearchScopes: searchScopes,
        ...(subtaskTokens > 0 ? {
            subtaskTokens,
            subtaskEstimatedCost: estimateCost(subtaskUsage, getModelPricing(models)).amounts,
        } : {}),
    };
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const budgetExhausted = (budget: Budget): StopCondition<any> => () => budget.exhausted;

/** Whether a tool call of the message was cut off while its input was streamed. */
const hasStreamingToolInput = (message: DeepSearchMessage | undefined) =>
    (message?.parts ?? []).some((part) =>
        (part.type.startsWith('tool-') || part.type === 'dynamic-tool') &&
        'state' in part && part.state === 'input-streaming');

const isQuestionCanceled = async (questionId: string) => {
    const question = await __unsafePrisma.deepSearchQuestion.findUnique({ where: { id: questionId }, select: { state: true } });
    return question?.state === 'CANCELED';
};

/**
 * Runs the Deep Search agent for a question: prepare → assemble context →
 * agent loop → finalize. Progress is published as snapshots while the agent
 * works. The question must have been claimed (state PROCESSING) by the caller.
 *
 * A question that ran before continues from its stored progress: it was
 * paused (the agent called a tool that waits for background work, see
 * `PausingTool`) or its run was interrupted (e.g. by a restart; the step that
 * was cut off is redone).
 */
export const runQuestion = async (questionId: string, abortSignal: AbortSignal) => {
    const question = await __unsafePrisma.deepSearchQuestion.findUniqueOrThrow({
        where: { id: questionId },
        include: {
            conversation: {
                include: {
                    questions: {
                        where: { state: 'COMPLETED' },
                        orderBy: { index: 'asc' },
                    },
                },
            },
        },
    });
    const { conversation } = question;
    const userId = question.askedById ?? conversation.createdById;
    if (!userId) {
        throw new DeepSearchRunError('ERROR_INTERNAL', 'The question has no owner.');
    }

    const limits = getRunLimits(question.mode, { codeFinderCalls: CODE_FINDER_MAX_CALLS, analyses: MAX_ANALYSES_PER_RUN });

    // Progress of earlier runs of the question (empty for a new question).
    const storedMessages = question.messages as unknown as DeepSearchMessage[];
    let latestMessage: DeepSearchMessage | undefined = storedMessages[storedMessages.length - 1];
    const ledger = new SourceLedger(question.sources as unknown as LedgerEntry[]);
    const budget = Budget.restore({
        maxSteps: limits.maxSteps,
        maxTokens: limits.maxTokens,
        maxDurationMs: limits.maxDurationMs,
        answerThreshold: env.DEEPSEARCH_ANSWER_PHASE_THRESHOLD,
    }, {
        steps: question.stepCount,
        inputTokens: question.inputTokens,
        cachedInputTokens: question.cachedInputTokens,
        outputTokens: question.outputTokens,
        usageByModel: (question.usageByModel ?? undefined) as UsageByModel | undefined,
        durationMs: question.activeDurationMs,
    });
    const lastSnapshot = await getLatestSnapshot(questionId).catch(() => undefined);
    const publisher = new SnapshotPublisher(questionId, {
        initialVersion: lastSnapshot?.version ?? 0,
        getProgress: () => getRunProgress(budget),
    });

    // Hard wall-clock limit: what is left of the research time.
    const runController = new AbortController();
    const onAbort = () => runController.abort(abortSignal.reason);
    abortSignal.addEventListener('abort', onAbort, { once: true });
    const hardTimeout = setTimeout(
        () => runController.abort(new DeepSearchRunError('ERROR_TOKEN_LIMIT_EXCEEDED', 'The research exceeded the maximum duration.')),
        Math.max(budget.remainingDurationMs, MIN_RUN_SEGMENT_MS),
    );
    // Runs without heartbeat are considered interrupted and resumed elsewhere.
    const heartbeat = setInterval(() => publisher.heartbeat(), RUN_HEARTBEAT_INTERVAL_MS);

    // Batches run while the question is paused: their usage is final whenever the run (re)starts.
    const subtaskUsage = question.mode === 'DEEP' ? await getFanoutUsage(questionId).catch(() => ({})) : {};

    // Set once resolved, so that failed runs can report their usage too.
    let runModels: ResolvedRunModels | undefined;
    const publish = (force = false) => {
        publisher.update({
            state: 'PROCESSING',
            message: latestMessage ? withSourceParts(latestMessage, ledger) : undefined,
            sources: ledger.entries,
            stepCount: budget.usage.steps,
        }, { force });
    };

    try {
        return await runAsUser({ userId }, async () => {
            const { prisma, org } = await requireAuthContext();

            // 1. Prepare
            const models = await resolveRunModels(conversation.languageModelKey);
            if (!models) {
                throw new DeepSearchRunError('ERROR_MODEL_NOT_CONFIGURED', 'No language model is configured.');
            }
            runModels = models;
            const scopeRepos = await expandSearchScopes(conversation.searchScopes as SearchScope[], org.id);
            const mentions = question.mentions as Mention[];
            const scopeWithMentions = scopeRepos.length > 0
                ? [...new Set([...scopeRepos, ...mentions.map((mention) => mention.repo)])]
                : [];

            const ctx: RunContext = {
                questionId,
                conversationId: conversation.id,
                userId,
                orgId: org.id,
                scopeRepos: scopeWithMentions,
                models: { main: models.main, fast: models.fast },
                abortSignal: runController.signal,
                budget,
                ledger,
                toolCache: new Map(),
                // Calls made before a pause count towards the limits.
                subagentCalls: { count: countToolCalls(latestMessage, CODE_FINDER_TOOL_NAME) },
                analysisCalls: { count: countToolCalls(latestMessage, RUN_ANALYSIS_TOOL_NAME) },
                callLimits: { codeFinder: limits.codeFinderCalls, analyses: limits.analyses },
                contextTracker: new ContextTracker(),
            };

            // 2. Assemble context
            const [mentionedFiles, agentContext, mcpServers] = await Promise.all([
                resolveMentionedFiles(mentions),
                // With the user's client: guidance repositories they cannot see are skipped.
                loadAgentContext({ prisma, orgId: org.id, userId }),
                getConfiguredMcpServers(),
            ]);
            for (const status of agentContext.sources) {
                if (status.error) {
                    logger.warn(`Question ${questionId}: the ${status.level} guidance repository was not loaded: ${status.error}`);
                }
            }
            const { guidance } = agentContext;
            mentionedFiles.forEach((file) => ledger.addSource({
                type: 'file',
                repo: file.repo,
                path: file.path,
                revision: file.revision,
                name: file.path.split('/').pop() ?? file.path,
            }));
            const autoInvokableSkills = agentContext.skills
                .filter((skill) => skill.autoInvoke)
                .map(({ id, name, description, instructions }) => ({ id, name, description, instructions }));
            // Skills invoked with `/name` in the question apply without being loaded
            // (including the ones the agent cannot load by itself).
            const invokedSkills = findInvokedSkills(question.text, agentContext.skills)
                .map(({ name, instructions }) => ({ name, instructions }));

            const previousTurns: PreviousTurn[] = conversation.questions
                .filter((previous) => previous.index < question.index)
                .map((previous) => {
                    const messages = previous.messages as unknown as DeepSearchMessage[];
                    return {
                        question: previous.text,
                        message: messages[messages.length - 1],
                        sources: previous.sources as unknown as LedgerEntry[],
                    };
                });

            const mcpConnectors = mcpServers.length > 0 ? await connectMcpServers(mcpServers) : undefined;

            try {
                // Deep mode can run batches of sub-agents.
                const fanOut = question.mode === 'DEEP' ? createFanOutTool(ctx) : undefined;
                const tools: Record<string, Tool> = {
                    ...createCodeTools(ctx),
                    [CODE_FINDER_TOOL_NAME]: createCodeFinderTool(ctx),
                    [READ_CONVERSATION_TOOL_NAME]: createReadConversationTool(ctx),
                    [RUN_ANALYSIS_TOOL_NAME]: createRunAnalysisTool(ctx),
                    [READ_ARTIFACT_TOOL_NAME]: createReadArtifactTool(ctx),
                    ...(autoInvokableSkills.length > 0 ? { [LOAD_SKILL_TOOL_NAME]: createLoadSkillTool(autoInvokableSkills) } : {}),
                    ...(fanOut ? { [FAN_OUT_TOOL_NAME]: fanOut.tool } : {}),
                    ...(mcpConnectors?.tools ?? {}),
                };

                // Tools that pause the run until their result is ready.
                const pausingTools: Record<string, PausingTool> = {
                    ...(fanOut ? { [FAN_OUT_TOOL_NAME]: fanOut.pausing } : {}),
                };
                const isPausingTool = (toolName: string) => toolName in pausingTools;

                if (latestMessage) {
                    const prepared = prepareResumedMessage(latestMessage, { isPausingTool });
                    if (prepared.droppedIncompleteStep) {
                        logger.info(`Question ${questionId}: redoing the step that was interrupted.`);
                    }
                    latestMessage = prepared.message;
                }
                publish(true);

                const systemPrompt = buildSystemPrompt({
                    scopeRepos: scopeWithMentions,
                    mentionedFiles,
                    skills: autoInvokableSkills,
                    invokedSkills,
                    externalServers: mcpConnectors?.servers ?? [],
                    guidance,
                    maxSteps: budget.limits.maxSteps,
                    mode: question.mode === 'DEEP' ? 'deep' : 'standard',
                });

                const cacheStrategy = env.SOURCEBOT_CHAT_PROMPT_CACHING_ENABLED === 'true'
                    ? getPromptCacheStrategy(models.main.model)
                    : undefined;
                const questionMessages = buildConversationMessages(previousTurns, question.text);

                // 3. Agent loop. When the agent calls a pausing tool, the stream
                // ends with the call unanswered. Its result may be ready right
                // away (e.g. invalid input), and the loop continues; otherwise the
                // question is paused and a later run continues from here.
                let streamError: string | undefined;
                while (true) {
                    const pending = findPendingToolCalls(latestMessage);
                    if (latestMessage && pending.length > 0) {
                        const settled = await settlePendingCalls(pending, pausingTools);
                        latestMessage = applyToolCallResults(latestMessage, settled.results);
                        if (settled.wait) {
                            const pausedMessage = withSourceParts(latestMessage, ledger);
                            pausedMessage.metadata = {
                                ...pausedMessage.metadata,
                                ...getRunMetadata(budget, models, conversation.searchScopes as SearchScope[], subtaskUsage),
                            };
                            if (!await pauseQuestion({ questionId, state: settled.wait, message: pausedMessage, ledger, budget, publisher })) {
                                throw new Error('Canceled');
                            }
                            // The background work may have progressed while the question was being paused.
                            const recheck = await settlePendingCalls(findPendingToolCalls(latestMessage), pausingTools);
                            if (!recheck.wait) {
                                await resumeQuestion(questionId);
                            } else if (recheck.wait !== settled.wait) {
                                await setPausedState(questionId, recheck.wait);
                            }
                            return;
                        }
                    }

                    const result = streamText({
                        model: models.main.model,
                        providerOptions: models.main.providerOptions,
                        temperature: models.main.temperature,
                        system: createSystemMessage(systemPrompt, cacheStrategy),
                        messages: [...questionMessages, ...await toResumeModelMessages(latestMessage, tools)],
                        tools,
                        toolChoice: 'auto',
                        prepareStep: createDeepSearchPrepareStep({
                            budget,
                            cacheStrategy,
                            compactionThresholdTokens: limits.contextCompactionTokens,
                            onCompacted: (toolCallId) => ctx.contextTracker.markCompacted([toolCallId]),
                        }),
                        stopWhen: [budgetExhausted(budget)],
                        abortSignal: runController.signal,
                        onStepFinish: (step) => {
                            budget.recordStep();
                            budget.recordUsage(step.usage, models.main.key);
                            publish();
                            if (isTruncatedStep(step)) {
                                runController.abort(new DeepSearchRunError('ERROR_INTERNAL', TRUNCATED_STREAM_MESSAGE));
                            }
                        },
                        experimental_telemetry: {
                            isEnabled: env.SOURCEBOT_TELEMETRY_PII_COLLECTION_ENABLED === 'true',
                            metadata: { deepSearchQuestionId: questionId },
                        },
                        onError: ({ error }) => {
                            logger.error(`Deep Search agent error (question ${questionId})`, error);
                        },
                    });

                    const uiStream = result.toUIMessageStream<DeepSearchMessage>({
                        sendReasoning: true,
                        onError: describeModelError,
                    }) as ReadableStream<UIMessageChunk>;

                    for await (const message of readUIMessageStream<DeepSearchMessage>({
                        // New steps are appended to the message of earlier runs.
                        message: latestMessage ? structuredClone(latestMessage) : undefined,
                        stream: uiStream,
                        onError: (error) => {
                            streamError = describeModelError(error);
                        },
                    })) {
                        latestMessage = message;
                        publish();
                    }

                    if (runController.signal.aborted) {
                        throw runController.signal.reason ?? new Error('Canceled');
                    }

                    // A provider that drops the connection ends the stream without a
                    // finish event; report that instead of a silent "no answer".
                    if (!streamError) {
                        const finishReason = await Promise.resolve(result.finishReason).catch(() => undefined);
                        const hasUnansweredToolCall = hasStreamingToolInput(latestMessage) ||
                            findPendingToolCalls(latestMessage).some((call) => !isPausingTool(call.toolName));
                        if (!finishReason || finishReason === 'other' || hasUnansweredToolCall) {
                            streamError = TRUNCATED_STREAM_MESSAGE;
                        }
                    }

                    // Continue only to settle the calls of pausing tools.
                    if (streamError || findPendingToolCalls(latestMessage).length === 0) {
                        break;
                    }
                }

                // 4. Finalize
                const finalMessage = withSourceParts(latestMessage ?? {
                    id: questionId,
                    role: 'assistant',
                    parts: [],
                }, ledger);
                finalMessage.metadata = {
                    ...finalMessage.metadata,
                    ...getRunMetadata(budget, models, conversation.searchScopes as SearchScope[], subtaskUsage),
                };

                await finalizeQuestion({
                    questionId,
                    conversationId: conversation.id,
                    isFirstQuestion: question.index === 0 && !conversation.title,
                    questionText: question.text,
                    message: finalMessage,
                    ledger,
                    budget,
                    modelKey: models.main.key,
                    fastModelConfig: models.fast.config,
                    errorMessage: streamError,
                    publisher,
                });
            } finally {
                await mcpConnectors?.close();
            }
        });
    } catch (error) {
        // Prefer the reason the run was stopped for (time limit, truncated
        // stream) over the abort error it surfaces as.
        const runStopReason = !abortSignal.aborted && runController.signal.aborted ? runController.signal.reason : undefined;
        // The cancellation may reach this process after the question was canceled.
        const canceled = abortSignal.aborted || await isQuestionCanceled(questionId).catch(() => false);
        const partialMessage = latestMessage ? withSourceParts(latestMessage, ledger) : undefined;
        if (partialMessage && runModels) {
            // Failed and canceled runs used tokens too: show them (and the cost) in the details.
            partialMessage.metadata = {
                ...partialMessage.metadata,
                ...getRunMetadata(budget, runModels, conversation.searchScopes as SearchScope[], subtaskUsage),
            };
        }
        await failQuestion({
            questionId,
            error: runStopReason ?? error,
            canceled,
            message: partialMessage,
            ledger,
            budget,
            publisher,
        });
    } finally {
        clearTimeout(hardTimeout);
        clearInterval(heartbeat);
        abortSignal.removeEventListener('abort', onAbort);
        publisher.dispose();
    }
};

/**
 * Marks a question as failed or canceled, keeping partial results.
 */
const failQuestion = async ({
    questionId,
    error,
    canceled,
    message,
    ledger,
    budget,
    publisher,
}: {
    questionId: string;
    error: unknown;
    canceled: boolean;
    message?: DeepSearchMessage;
    ledger: SourceLedger;
    budget: Budget;
    publisher: SnapshotPublisher;
}) => {
    const code: DeepSearchErrorCode | undefined = canceled
        ? undefined
        : error instanceof DeepSearchRunError ? error.code : 'ERROR_INTERNAL';
    const errorMessage = canceled
        ? undefined
        : describeModelError(error);

    if (!canceled) {
        logger.error(`Deep Search question ${questionId} failed`, error);
    }
    // Batches started by the run stop with it.
    await cancelFanoutBatches(questionId).catch((cancelError) => logger.error(`Failed to stop the batches of ${questionId}`, cancelError));

    const state = canceled ? 'CANCELED' : 'ERROR';
    const failed = await __unsafePrisma.deepSearchQuestion.update({
        where: { id: questionId },
        data: {
            state,
            errorCode: code ?? null,
            errorMessage: errorMessage ?? null,
            messages: (message ? [message] : []) as unknown as Prisma.InputJsonValue,
            sources: ledger.entries as unknown as Prisma.InputJsonValue,
            stepCount: budget.usage.steps,
            ...getRunProgress(budget),
            finishedAt: new Date(),
        },
        select: { conversationId: true, text: true },
    });

    // Give an untitled conversation the question as its title so it can be found in the list.
    await __unsafePrisma.deepSearchConversation.updateMany({
        where: { id: failed.conversationId, title: null },
        data: { title: truncateTitle(failed.text) },
    });

    publisher.update({
        state,
        message,
        sources: ledger.entries,
        stepCount: budget.usage.steps,
        errorCode: code,
        errorMessage,
    }, { force: true });
    await publisher.flush();
};
