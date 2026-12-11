import 'server-only';
import { Prisma } from "@sourcebot/db";
import { createLogger, env } from "@sourcebot/shared";
import { readUIMessageStream, StopCondition, streamText, Tool, UIMessageChunk } from "ai";
import { __unsafePrisma } from "@/prisma";
import { getAuthContext, runAsUser } from "@/middleware/withAuth";
import { isServiceError } from "@/lib/utils";
import { getFileSource } from "@/features/git";
import { getVisibleSkills } from "@/features/skills/skills.server";
import { createLoadSkillTool, LOAD_SKILL_TOOL_NAME } from "@/features/skills/loadSkillTool";
import { connectMcpServers, getConfiguredMcpServers } from "@/features/agentKit/mcpConnectors/mcpConnectors.server";
import { createSystemMessage, getPromptCacheStrategy } from "@/features/agentKit/promptCaching";
import type { SearchScope } from "@/features/deepSearch/message/types";
import { DEEPSEARCH_AGENT_SOURCE } from "../constants";
import type { DeepSearchErrorCode, DeepSearchMessage, LedgerEntry, Mention } from "../types";
import { Budget } from "./budget";
import type { RunContext } from "./context";
import { SnapshotPublisher } from "./events";
import { finalizeQuestion } from "./finalize";
import { SourceLedger } from "./ledger";
import { resolveRunModels, estimateRunCost } from "./models";
import { createDeepSearchPrepareStep } from "./prepareStep";
import { buildConversationMessages, buildSystemPrompt, PreviousTurn, ResolvedFile } from "./promptBuilder";
import { createCodeTools } from "./tools";
import { createCodeFinderTool } from "./codeFinder";
import { loadGuidanceLayers } from "../guidance/guidance.server";
import { CODE_FINDER_TOOL_NAME } from "../codeFinder/types";
import { READ_CONVERSATION_TOOL_NAME } from "../conversationReader/types";
import { createReadConversationTool } from "./readConversation";
import { READ_ARTIFACT_TOOL_NAME, RUN_ANALYSIS_TOOL_NAME } from "../analysis/types";
import { createReadArtifactTool, createRunAnalysisTool } from "./runAnalysis";
import { describeModelError, isTruncatedStep, TRUNCATED_STREAM_MESSAGE } from "./errors";
import { truncateTitle } from "./answer";
import { ContextTracker } from "./contextTracker";

const logger = createLogger('deepsearch-runtime');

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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const budgetExhausted = (budget: Budget): StopCondition<any> => () => budget.exhausted;

/**
 * Runs the Deep Search agent for a question: prepare → assemble context →
 * agent loop → finalize. Progress is published as snapshots while the agent
 * works. The question must have been claimed (state PROCESSING) by the caller.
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

    const publisher = new SnapshotPublisher(questionId);
    const ledger = new SourceLedger();
    const budget = new Budget({
        maxSteps: env.DEEPSEARCH_MAX_STEP_COUNT,
        maxTokens: env.DEEPSEARCH_MAX_TOKENS,
        maxDurationMs: env.DEEPSEARCH_MAX_DURATION_MS,
        answerThreshold: env.DEEPSEARCH_ANSWER_PHASE_THRESHOLD,
    });

    // Hard wall-clock limit.
    const runController = new AbortController();
    const onAbort = () => runController.abort(abortSignal.reason);
    abortSignal.addEventListener('abort', onAbort, { once: true });
    const hardTimeout = setTimeout(() => runController.abort(new DeepSearchRunError('ERROR_TOKEN_LIMIT_EXCEEDED', 'The research exceeded the maximum duration.')), env.DEEPSEARCH_MAX_DURATION_MS);

    let latestMessage: DeepSearchMessage | undefined;
    const publish = (state: 'PROCESSING', force = false) => {
        publisher.update({
            state,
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
                subagentCalls: { count: 0 },
                contextTracker: new ContextTracker(),
            };

            publish('PROCESSING', true);

            // 2. Assemble context
            const [mentionedFiles, skills, guidance, mcpServers] = await Promise.all([
                resolveMentionedFiles(mentions),
                getVisibleSkills({ prisma, orgId: org.id, userId }),
                loadGuidanceLayers(org.id, userId),
                getConfiguredMcpServers(),
            ]);
            mentionedFiles.forEach((file) => ledger.addSource({
                type: 'file',
                repo: file.repo,
                path: file.path,
                revision: file.revision,
                name: file.path.split('/').pop() ?? file.path,
            }));
            const autoInvokableSkills = skills
                .filter((skill) => skill.autoInvoke)
                .map(({ id, name, description, instructions }) => ({ id, name, description, instructions }));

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
                const tools: Record<string, Tool> = {
                    ...createCodeTools(ctx),
                    [CODE_FINDER_TOOL_NAME]: createCodeFinderTool(ctx),
                    [READ_CONVERSATION_TOOL_NAME]: createReadConversationTool(ctx),
                    [RUN_ANALYSIS_TOOL_NAME]: createRunAnalysisTool(ctx),
                    [READ_ARTIFACT_TOOL_NAME]: createReadArtifactTool(ctx),
                    ...(autoInvokableSkills.length > 0 ? { [LOAD_SKILL_TOOL_NAME]: createLoadSkillTool(autoInvokableSkills) } : {}),
                    ...(mcpConnectors?.tools ?? {}),
                };

                const systemPrompt = buildSystemPrompt({
                    scopeRepos: scopeWithMentions,
                    mentionedFiles,
                    skills: autoInvokableSkills,
                    externalServers: mcpConnectors?.servers ?? [],
                    guidance,
                    maxSteps: budget.limits.maxSteps,
                });

                const cacheStrategy = env.SOURCEBOT_CHAT_PROMPT_CACHING_ENABLED === 'true'
                    ? getPromptCacheStrategy(models.main.model)
                    : undefined;

                // 3. Agent loop
                const result = streamText({
                    model: models.main.model,
                    providerOptions: models.main.providerOptions,
                    temperature: models.main.temperature,
                    system: createSystemMessage(systemPrompt, cacheStrategy),
                    messages: buildConversationMessages(previousTurns, question.text),
                    tools,
                    toolChoice: 'auto',
                    prepareStep: createDeepSearchPrepareStep({
                        budget,
                        cacheStrategy,
                        compactionThresholdTokens: env.DEEPSEARCH_CONTEXT_COMPACTION_TOKENS,
                        onCompacted: (toolCallId) => ctx.contextTracker.markCompacted([toolCallId]),
                    }),
                    stopWhen: [budgetExhausted(budget)],
                    abortSignal: runController.signal,
                    onStepFinish: (step) => {
                        budget.recordStep();
                        budget.recordUsage(step.usage, models.main.key);
                        publish('PROCESSING');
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

                let streamError: string | undefined;
                for await (const message of readUIMessageStream<DeepSearchMessage>({
                    stream: uiStream,
                    onError: (error) => {
                        streamError = describeModelError(error);
                    },
                })) {
                    latestMessage = message;
                    publish('PROCESSING');
                }

                if (runController.signal.aborted) {
                    throw runController.signal.reason ?? new Error('Canceled');
                }

                // A provider that drops the connection ends the stream without a
                // finish event; report that instead of a silent "no answer".
                if (!streamError) {
                    const finishReason = await Promise.resolve(result.finishReason).catch(() => undefined);
                    const hasPendingToolCall = latestMessage?.parts.some((part) =>
                        (part.type.startsWith('tool-') || part.type === 'dynamic-tool') &&
                        'state' in part && (part.state === 'input-streaming' || part.state === 'input-available'));
                    if (!finishReason || finishReason === 'other' || hasPendingToolCall) {
                        streamError = TRUNCATED_STREAM_MESSAGE;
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
                    modelName: models.main.displayName,
                    totalInputTokens: budget.usage.inputTokens,
                    totalOutputTokens: budget.usage.outputTokens,
                    totalTokens: budget.usage.totalTokens,
                    totalCacheReadTokens: budget.usage.cachedInputTokens,
                    estimatedCost: estimateRunCost(budget, models).amounts,
                    totalResponseTimeMs: budget.usage.durationMs,
                    selectedSearchScopes: conversation.searchScopes as SearchScope[],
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
        await failQuestion({
            questionId,
            error: runStopReason ?? error,
            canceled: abortSignal.aborted,
            message: latestMessage ? withSourceParts(latestMessage, ledger) : undefined,
            ledger,
            budget,
            publisher,
        });
    } finally {
        clearTimeout(hardTimeout);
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
            inputTokens: budget.usage.inputTokens,
            cachedInputTokens: budget.usage.cachedInputTokens,
            outputTokens: budget.usage.outputTokens,
            usageByModel: budget.usageByModel as Prisma.InputJsonValue,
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
