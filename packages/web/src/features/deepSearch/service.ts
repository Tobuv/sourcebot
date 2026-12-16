import 'server-only';
import { DeepSearchArtifact, DeepSearchConversation, DeepSearchQuestion, Prisma } from "@sourcebot/db";
import { createLogger, env } from "@sourcebot/shared";
import { randomBytes } from "crypto";
import { StatusCodes } from "http-status-codes";
import { getAuditService } from "@/ee/features/audit/factory";
import { getConfiguredLanguageModels } from "@/features/llm/models.server";
import { getLanguageModelKey } from "@/features/llm/types";
import type { SearchScope } from "@/features/deepSearch/message/types";
import { ErrorCode } from "@/lib/errorCodes";
import { notFound, ServiceError } from "@/lib/serviceError";
import { sew } from "@/middleware/sew";
import { withOptionalAuth } from "@/middleware/withAuth";
import { __unsafePrisma } from "@/prisma";
import { checkConcurrentRuns, checkDeepSearchAccess, DeepSearchAccessContext, EntitlementUsage, getEffectivePermissions, getEntitlementUsage } from "./access";
import { getSnapshotFromQuestion, publishQuestionState } from "./runtime/events";
import { cancelFanoutBatches, decideFanoutBatch } from "./fanout/batch.server";
import { getActiveBatchSummaries, getBatchSpec } from "./fanout/summary.server";
import { getLedgerRepos } from "./runtime/ledger";
import { deleteArtifactFiles, readArtifactContent } from "./artifacts/artifacts.server";
import { findInaccessibleRepoAccess, repoAccessDenied } from "./repoAccess";
import type {
    AddQuestionRequest,
    ConversationResponse,
    ConversationSummary,
    CreateConversationRequest,
    FanoutApprovalRequest,
    FanoutApprovalResponse,
    ListConversationsQuery,
    QuestionResponse,
} from "./schemas";
import { getDeepSearchSettings } from "./settings";
import type { DeepSearchErrorCode, DeepSearchMode, DeepSearchQuestionSource, LedgerEntry, Mention, QuestionSnapshot } from "./types";
import { ACTIVE_QUESTION_STATES, isActiveState } from "./constants";
import { enqueueQuestion, publishCancel } from "./worker/queue";

const logger = createLogger('deepsearch-service');
const auditService = getAuditService();

type ConversationWithQuestions = DeepSearchConversation & {
    questions: (DeepSearchQuestion & { artifacts: DeepSearchArtifact[] })[];
};

export const getConversationUrl = (id: string) => `${env.AUTH_URL}/deepsearch/${id}`;
export const getShareUrl = (token: string) => `${env.AUTH_URL}/deepsearch/shared/${token}`;
export const getArtifactUrl = (id: string) => `${env.AUTH_URL}/api/v1/deepsearch/artifacts/${id}`;

const toQuestionResponse = (question: DeepSearchQuestion & { artifacts: DeepSearchArtifact[] }, includeMessages: boolean): QuestionResponse => ({
    id: question.id,
    index: question.index,
    question: question.text,
    mentions: question.mentions as Mention[],
    state: question.state,
    mode: question.mode === 'DEEP' ? 'deep' : 'standard',
    error: question.state === 'ERROR' ? {
        code: (question.errorCode ?? 'ERROR_INTERNAL') as DeepSearchErrorCode,
        message: question.errorMessage ?? 'Unknown error',
        retryAfter: question.retryAfter?.toISOString(),
    } : undefined,
    answer: question.answer ?? undefined,
    sources: question.sources as LedgerEntry[],
    artifacts: question.artifacts.map((artifact) => ({
        id: artifact.id,
        name: artifact.name,
        mimeType: artifact.mimeType,
        size: artifact.size,
        url: getArtifactUrl(artifact.id),
    })),
    stepCount: question.stepCount,
    usage: { inputTokens: question.inputTokens, outputTokens: question.outputTokens },
    source: question.source,
    createdAt: question.createdAt.toISOString(),
    startedAt: question.startedAt?.toISOString(),
    finishedAt: question.finishedAt?.toISOString(),
    ...(includeMessages ? { messages: question.messages as unknown[] } : {}),
});

const toConversationResponse = (conversation: ConversationWithQuestions, { includeMessages, isOwner }: { includeMessages: boolean, isOwner: boolean }): ConversationResponse => ({
    id: conversation.id,
    title: conversation.title ?? undefined,
    url: getConversationUrl(conversation.id),
    shareUrl: isOwner && conversation.shareToken ? getShareUrl(conversation.shareToken) : undefined,
    isOwner,
    searchScopes: conversation.searchScopes as SearchScope[],
    languageModelKey: conversation.languageModelKey ?? undefined,
    createdAt: conversation.createdAt.toISOString(),
    updatedAt: conversation.updatedAt.toISOString(),
    questions: conversation.questions.map((question) => toQuestionResponse(question, includeMessages)),
});

const conversationInclude = {
    questions: {
        orderBy: { index: 'asc' },
        include: { artifacts: true },
    },
} satisfies Prisma.DeepSearchConversationInclude;

const forbidden = (message: string): ServiceError => ({
    statusCode: StatusCodes.FORBIDDEN,
    errorCode: ErrorCode.INSUFFICIENT_PERMISSIONS,
    message,
});

/**
 * Loads a conversation and checks that the caller may view it: the owner,
 * users it was shared with, or anyone with the share token (when sharing is
 * enabled). Viewers other than the owner must have access to every
 * repository the answers draw on.
 */
const loadViewableConversation = async (
    ctx: DeepSearchAccessContext,
    { conversationId, shareToken }: { conversationId?: string, shareToken?: string },
): Promise<{ conversation: ConversationWithQuestions, isOwner: boolean } | ServiceError> => {
    const conversation = await ctx.prisma.deepSearchConversation.findFirst({
        where: {
            orgId: ctx.org.id,
            ...(conversationId ? { id: conversationId } : { shareToken }),
        },
        include: { ...conversationInclude, sharedWith: { select: { userId: true } } },
    });
    if (!conversation || (!conversationId && !shareToken)) {
        return notFound('Conversation not found');
    }

    const isOwner = !!ctx.user && conversation.createdById === ctx.user.id;
    if (isOwner) {
        return { conversation, isOwner };
    }

    const settings = getDeepSearchSettings(ctx.org);
    const isSharedWithUser = !!ctx.user && conversation.sharedWith.some((access) => access.userId === ctx.user!.id);
    const hasValidShareToken = settings.sharingEnabled && !!shareToken && conversation.shareToken === shareToken;
    if (!isSharedWithUser && !hasValidShareToken) {
        return notFound('Conversation not found');
    }

    const denied = await checkViewerRepoAccess(ctx, {
        repoIds: conversation.questions.flatMap((question) => question.referencedRepoIds),
        // Questions that are still running (or were canceled) have no referenced
        // repositories yet; their sources tell which repositories they touched.
        repoNames: conversation.questions.flatMap((question) => getLedgerRepos((question.sources ?? []) as LedgerEntry[])),
    });
    if (denied) {
        return denied;
    }

    return { conversation, isOwner };
};

const checkViewerRepoAccess = (ctx: DeepSearchAccessContext, refs: { repoIds?: number[], repoNames?: string[] }) =>
    findInaccessibleRepoAccess({ orgId: ctx.org.id, unscoped: __unsafePrisma, scoped: ctx.prisma }, refs);

const loadOwnedConversation = async (ctx: DeepSearchAccessContext, conversationId: string) => {
    const conversation = await ctx.prisma.deepSearchConversation.findFirst({
        where: { id: conversationId, orgId: ctx.org.id },
        include: conversationInclude,
    });
    if (!conversation) {
        return notFound('Conversation not found');
    }
    if (!ctx.user || conversation.createdById !== ctx.user.id) {
        return forbidden('Only the owner of a conversation can modify it.');
    }
    return conversation;
};

/**
 * The key of the model of the user's most recent conversation, if that model
 * is still configured. Used as the default for clients that do not choose a
 * model (REST, MCP, Slack), so they use the model the user picked in the app.
 */
export const getLastUsedLanguageModelKey = async (ctx: Pick<DeepSearchAccessContext, 'org' | 'user'>, configuredKeys: string[]) => {
    if (!ctx.user) {
        return undefined;
    }
    const recent = await __unsafePrisma.deepSearchConversation.findMany({
        where: { orgId: ctx.org.id, createdById: ctx.user.id, languageModelKey: { not: null } },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: { languageModelKey: true },
    });
    return recent.map((conversation) => conversation.languageModelKey!).find((key) => configuredKeys.includes(key));
};

const resolveLanguageModelKey = async (ctx: DeepSearchAccessContext, requested: string | undefined): Promise<string | ServiceError> => {
    const models = await getConfiguredLanguageModels();
    if (models.length === 0) {
        return {
            statusCode: StatusCodes.BAD_REQUEST,
            errorCode: ErrorCode.INVALID_REQUEST_BODY,
            message: 'No language models are configured. Configure at least one language model to use Deep Search.',
        };
    }
    if (!requested) {
        const lastUsed = await getLastUsedLanguageModelKey(ctx, models.map(getLanguageModelKey));
        if (lastUsed) {
            return lastUsed;
        }
        const preferred = models.find((model) => model.deepSearchRole === 'main') ?? models[0];
        return getLanguageModelKey(preferred);
    }
    if (!models.some((model) => getLanguageModelKey(model) === requested)) {
        return {
            statusCode: StatusCodes.BAD_REQUEST,
            errorCode: ErrorCode.INVALID_REQUEST_BODY,
            message: `Language model "${requested}" is not configured.`,
        };
    }
    return requested;
};

const resolveSearchScopes = async (ctx: DeepSearchAccessContext, request: CreateConversationRequest): Promise<SearchScope[] | ServiceError> => {
    const scopes: SearchScope[] = [...(request.searchScopes ?? [])];
    if (request.repos && request.repos.length > 0) {
        const repos = await ctx.prisma.repo.findMany({
            where: { orgId: ctx.org.id, name: { in: request.repos } },
            select: { name: true, displayName: true, external_codeHostType: true },
        });
        const missing = request.repos.filter((name) => !repos.some((repo) => repo.name === name));
        if (missing.length > 0) {
            return {
                statusCode: StatusCodes.BAD_REQUEST,
                errorCode: ErrorCode.REPOSITORY_NOT_FOUND,
                message: `Repositories not found: ${missing.join(', ')}`,
            };
        }
        repos.forEach((repo) => scopes.push({
            type: 'repo',
            value: repo.name,
            name: repo.displayName ?? repo.name,
            codeHostType: repo.external_codeHostType,
        }));
    }
    return scopes;
};

const audit = async (ctx: DeepSearchAccessContext, action: string, conversationId: string, source?: string) => {
    if (!ctx.user) {
        return;
    }
    await auditService.createAudit({
        action,
        actor: { id: ctx.user.id, type: 'user' },
        target: { id: conversationId, type: 'deepsearch_conversation' },
        orgId: ctx.org.id,
        metadata: source ? { source } : undefined,
    }).catch((error) => logger.warn(`Failed to write audit event ${action}`, error));
};

const toQuestionMode = (mode: DeepSearchMode | undefined) => mode === 'deep' ? 'DEEP' as const : 'STANDARD' as const;

const enqueueOrFail = async (questionId: string) => {
    try {
        await enqueueQuestion(questionId);
    } catch (error) {
        logger.error(`Failed to enqueue question ${questionId}`, error);
        await __unsafePrisma.deepSearchQuestion.update({
            where: { id: questionId },
            data: { state: 'ERROR', errorCode: 'ERROR_INTERNAL', errorMessage: 'Failed to schedule the research.', finishedAt: new Date() },
        });
        throw error;
    }
};

/**
 * Creates a conversation with its first question and schedules the research.
 */
export const createConversation = (request: CreateConversationRequest, { source = 'web' }: { source?: DeepSearchQuestionSource } = {}) => sew(() =>
    withOptionalAuth(async (ctx) => {
        const denied = await checkDeepSearchAccess(ctx, request.mode === 'deep' ? 'deep' : 'write');
        if (denied) {
            return denied;
        }

        const languageModelKey = await resolveLanguageModelKey(ctx, request.languageModelKey);
        if (typeof languageModelKey !== 'string') {
            return languageModelKey;
        }
        const searchScopes = await resolveSearchScopes(ctx, request);
        if (!Array.isArray(searchScopes)) {
            return searchScopes;
        }

        const conversation = await ctx.prisma.deepSearchConversation.create({
            data: {
                orgId: ctx.org.id,
                createdById: ctx.user!.id,
                searchScopes: searchScopes as unknown as Prisma.InputJsonValue,
                languageModelKey,
                questions: {
                    create: {
                        index: 0,
                        text: request.question,
                        mentions: (request.mentions ?? []) as unknown as Prisma.InputJsonValue,
                        askedById: ctx.user!.id,
                        source,
                        mode: toQuestionMode(request.mode),
                    },
                },
            },
            include: conversationInclude,
        });

        await enqueueOrFail(conversation.questions[0].id);
        await audit(ctx, 'deepsearch.created', conversation.id, source);

        return toConversationResponse(conversation, { includeMessages: false, isOwner: true });
    }));

/**
 * Adds a follow-up question to a conversation and schedules the research.
 */
export const addQuestion = (conversationId: string, request: AddQuestionRequest, { source = 'web' }: { source?: DeepSearchQuestionSource } = {}) => sew(() =>
    withOptionalAuth(async (ctx) => {
        const denied = await checkDeepSearchAccess(ctx, request.mode === 'deep' ? 'deep' : 'write');
        if (denied) {
            return denied;
        }
        const conversation = await loadOwnedConversation(ctx, conversationId);
        if ('statusCode' in conversation) {
            return conversation;
        }
        if (conversation.questions.some((question) => isActiveState(question.state))) {
            return {
                statusCode: StatusCodes.CONFLICT,
                errorCode: ErrorCode.DEEPSEARCH_QUESTION_IN_PROGRESS,
                message: 'A question is still being researched in this conversation. Wait for it to finish or cancel it.',
            } satisfies ServiceError;
        }

        const index = conversation.questions.reduce((max, question) => Math.max(max, question.index), -1) + 1;
        const question = await ctx.prisma.deepSearchQuestion.create({
            data: {
                conversationId,
                index,
                text: request.question,
                mentions: (request.mentions ?? []) as unknown as Prisma.InputJsonValue,
                askedById: ctx.user!.id,
                source,
                mode: toQuestionMode(request.mode),
            },
        });
        await ctx.prisma.deepSearchConversation.update({
            where: { id: conversationId },
            data: { updatedAt: new Date() },
        });
        await enqueueOrFail(question.id);

        const updated = await ctx.prisma.deepSearchConversation.findUniqueOrThrow({
            where: { id: conversationId },
            include: conversationInclude,
        });
        return toConversationResponse(updated, { includeMessages: false, isOwner: true });
    }));

/**
 * Returns a conversation the caller may view.
 */
export const getConversation = (
    { conversationId, shareToken }: { conversationId?: string, shareToken?: string },
    { includeMessages = false }: { includeMessages?: boolean } = {},
) => sew(() =>
    withOptionalAuth(async (ctx) => {
        const denied = await checkDeepSearchAccess(ctx, 'read');
        if (denied) {
            return denied;
        }
        const result = await loadViewableConversation(ctx, { conversationId, shareToken });
        if ('statusCode' in result) {
            return result;
        }
        return addFanoutSummaries(toConversationResponse(result.conversation, { includeMessages, isOwner: result.isOwner }));
    }));

/** Adds the batches of sub-tasks that run or await approval to the questions being researched. */
const addFanoutSummaries = async (conversation: ConversationResponse) => {
    await Promise.all(conversation.questions
        .filter((question) => isActiveState(question.state))
        .map(async (question) => {
            const fanout = await getActiveBatchSummaries(question.id);
            if (fanout.length > 0) {
                question.fanout = fanout;
            }
        }));
    return conversation;
};

export type DeepSearchViewerAccess = {
    enabled: boolean;
    /** Whether conversations can be shared through links. */
    sharingEnabled: boolean;
    isAuthenticated: boolean;
    read: boolean;
    write: boolean;
    /** Whether the viewer may ask questions in deep mode. */
    deep: boolean;
    /** The viewer's quota usage; undefined when they cannot run Deep Searches or have no quota. */
    usage?: EntitlementUsage;
};

/**
 * What the current viewer may do with Deep Search, used by the pages to decide
 * what to render. Write access here does not account for usage limits; those
 * are checked when a question is asked.
 */
export const getDeepSearchViewerAccess = () => sew(() =>
    withOptionalAuth(async (ctx): Promise<DeepSearchViewerAccess> => {
        const { enabled, sharingEnabled } = getDeepSearchSettings(ctx.org);
        if (!enabled || !ctx.user) {
            return { enabled, sharingEnabled, isAuthenticated: !!ctx.user, read: false, write: false, deep: false };
        }
        const permissions = await getEffectivePermissions(ctx);
        const usage = permissions.write ? await getEntitlementUsage(ctx.org.id, ctx.user.id) : undefined;
        return { enabled, sharingEnabled, isAuthenticated: true, ...permissions, usage };
    }));

/**
 * Lists the caller's own conversations, most recently updated first.
 */
export const listConversations = ({ query, limit, cursor }: ListConversationsQuery) => sew(() =>
    withOptionalAuth(async (ctx) => {
        const denied = await checkDeepSearchAccess(ctx, 'read');
        if (denied) {
            return denied;
        }

        const where: Prisma.DeepSearchConversationWhereInput = {
            orgId: ctx.org.id,
            createdById: ctx.user!.id,
            ...(query ? {
                OR: [
                    { title: { contains: query, mode: 'insensitive' } },
                    { questions: { some: { text: { contains: query, mode: 'insensitive' } } } },
                    { questions: { some: { answer: { contains: query, mode: 'insensitive' } } } },
                ],
            } : {}),
        };

        const conversations = await ctx.prisma.deepSearchConversation.findMany({
            where,
            orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
            take: limit + 1,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            include: {
                questions: {
                    orderBy: { index: 'desc' },
                    take: 1,
                    select: { text: true, state: true },
                },
            },
        });

        const page = conversations.slice(0, limit);
        const summaries: ConversationSummary[] = page.map((conversation) => ({
            id: conversation.id,
            title: conversation.title ?? undefined,
            url: getConversationUrl(conversation.id),
            latestQuestion: conversation.questions[0]?.text,
            latestState: conversation.questions[0]?.state,
            createdAt: conversation.createdAt.toISOString(),
            updatedAt: conversation.updatedAt.toISOString(),
        }));

        return {
            conversations: summaries,
            nextCursor: conversations.length > limit ? page[page.length - 1]?.id : undefined,
        };
    }));

/** Active states in which no worker runs the question. */
const NOT_RUNNING_STATES = ACTIVE_QUESTION_STATES.filter((state) => state !== 'PROCESSING');

const cancelActiveQuestions = async (ctx: DeepSearchAccessContext, conversation: ConversationWithQuestions) => {
    const active = conversation.questions.filter((question) => isActiveState(question.state));
    let canceled = 0;
    for (const question of active) {
        const cancel = (states: string[]) => ctx.prisma.deepSearchQuestion.updateMany({
            where: { id: question.id, state: { in: states as typeof NOT_RUNNING_STATES } },
            data: { state: 'CANCELED', finishedAt: new Date() },
        });
        // The state may have changed since the conversation was loaded (e.g. a paused question resumed).
        const notRunning = (await cancel(NOT_RUNNING_STATES)).count > 0;
        const running = !notRunning && (await cancel(['PROCESSING'])).count > 0;
        if (!notRunning && !running) {
            continue;
        }
        canceled += 1;
        // Stops the run, or the background work of a paused question.
        await publishCancel(question.id).catch((error) => logger.warn(`Failed to publish cancel for ${question.id}`, error));
        if (notRunning) {
            // A paused question may be waiting for a batch of sub-agents; a running one stops its batches itself.
            await cancelFanoutBatches(question.id).catch((error) => logger.error(`Failed to stop the batches of ${question.id}`, error));
            // A running question publishes its outcome itself; a queued or paused one does not.
            await publishQuestionState(question.id).catch(() => undefined);
            // The worker never sees these questions finish; tell Slack here.
            void import('./slack/events.server')
                .then(({ notifySlackQuestionFinished }) => notifySlackQuestionFinished(question.id))
                .catch((error) => logger.warn(`Failed to notify Slack about ${question.id}`, error));
        }
    }
    return canceled;
};

/**
 * Cancels the question being researched in a conversation, if any.
 */
export const cancelConversation = (conversationId: string) => sew(() =>
    withOptionalAuth(async (ctx) => {
        const denied = await checkDeepSearchAccess(ctx, 'read');
        if (denied) {
            return denied;
        }
        const conversation = await loadOwnedConversation(ctx, conversationId);
        if ('statusCode' in conversation) {
            return conversation;
        }
        const canceled = await cancelActiveQuestions(ctx, conversation);
        if (canceled > 0) {
            await audit(ctx, 'deepsearch.canceled', conversationId);
        }
        return { canceled };
    }));

/**
 * Decides on the batch of sub-tasks (deep mode) that waits for the owner's
 * approval after its pilot: `continue` runs the remaining items; `adjust` and
 * `skip` end the batch, and the agent continues with the pilot's results (and
 * the comment).
 */
export const decideFanoutApproval = (conversationId: string, request: FanoutApprovalRequest) => sew(() =>
    withOptionalAuth(async (ctx): Promise<FanoutApprovalResponse | ServiceError> => {
        // Only `continue` runs anything: it is checked against the quota and
        // the concurrency limit below, not here.
        const denied = await checkDeepSearchAccess(ctx, 'read');
        if (denied) {
            return denied;
        }
        const conversation = await loadOwnedConversation(ctx, conversationId);
        if ('statusCode' in conversation) {
            return conversation;
        }
        const comment = request.comment || undefined;
        if (request.decision === 'adjust' && !comment) {
            return {
                statusCode: StatusCodes.BAD_REQUEST,
                errorCode: ErrorCode.INVALID_REQUEST_BODY,
                message: 'Say what to change in `comment`.',
            } satisfies ServiceError;
        }

        const noPendingApproval: ServiceError = {
            statusCode: StatusCodes.CONFLICT,
            errorCode: ErrorCode.DEEPSEARCH_NO_PENDING_APPROVAL,
            message: 'Nothing in this conversation is waiting for approval.',
        };
        const question = conversation.questions.find((question) => question.state === 'AWAITING_APPROVAL');
        const batch = question
            ? await __unsafePrisma.deepSearchFanoutBatch.findFirst({ where: { questionId: question.id, state: 'AWAITING_APPROVAL' } })
            : null;
        if (!batch || !ctx.user) {
            return noPendingApproval;
        }

        if (request.decision === 'continue') {
            const permissions = await getEffectivePermissions(ctx);
            if (!permissions.deep) {
                return forbidden('You do not have permission to use deep mode.');
            }
            // The remaining items count towards the quota: check that they fit.
            const estimate = getBatchSpec(batch).estimate;
            const usage = await getEntitlementUsage(ctx.org.id, ctx.user.id);
            if (usage && estimate && usage.used + estimate.quota > usage.limit) {
                return {
                    statusCode: StatusCodes.TOO_MANY_REQUESTS,
                    errorCode: ErrorCode.DEEPSEARCH_ENTITLEMENT_EXCEEDED,
                    message: `The remaining ${estimate.remainingItems} items count as ${estimate.quota} Deep Searches, but only ${Math.max(0, usage.limit - usage.used)} of the ${usage.limit} allowed per ${usage.window.toLowerCase()} by "${usage.name}" are left.${usage.resetsAt ? ` More are available after ${usage.resetsAt.toISOString()}.` : ''}`,
                } satisfies ServiceError;
            }
            // A question that awaits approval holds no concurrent run.
            const busy = await checkConcurrentRuns(ctx.user.id, { action: 'continue' });
            if (busy) {
                return busy;
            }
        }

        const decided = await decideFanoutBatch(batch, {
            action: request.decision,
            ...(comment ? { comment } : {}),
            userId: ctx.user.id,
            at: new Date().toISOString(),
        });
        if (!decided) {
            return noPendingApproval;
        }
        await audit(ctx, `deepsearch.fanout_${request.decision}`, conversationId);
        return { batchId: batch.id, decision: request.decision };
    }));

export const deleteConversation = (conversationId: string) => sew(() =>
    withOptionalAuth(async (ctx) => {
        const denied = await checkDeepSearchAccess(ctx, 'read');
        if (denied) {
            return denied;
        }
        const conversation = await loadOwnedConversation(ctx, conversationId);
        if ('statusCode' in conversation) {
            return conversation;
        }
        await cancelActiveQuestions(ctx, conversation);
        await ctx.prisma.deepSearchConversation.delete({ where: { id: conversationId } });
        // Rows are deleted by cascade; the stored files are not.
        await deleteArtifactFiles(conversation.questions.flatMap((question) => question.artifacts.map((artifact) => artifact.storageKey)));
        await audit(ctx, 'deepsearch.deleted', conversationId);
        return { deleted: true };
    }));

/**
 * Returns an artifact and its content if the caller may view its
 * conversation (as the owner, a user it was shared with, or with the share
 * token). The same repository checks as for the conversation apply.
 */
export const getArtifactForViewer = ({ artifactId, shareToken }: { artifactId: string, shareToken?: string }) => sew(() =>
    withOptionalAuth(async (ctx) => {
        const denied = await checkDeepSearchAccess(ctx, 'read');
        if (denied) {
            return denied;
        }
        const artifact = await __unsafePrisma.deepSearchArtifact.findFirst({
            where: { id: artifactId, question: { conversation: { orgId: ctx.org.id } } },
            include: { question: { select: { conversationId: true } } },
        });
        if (!artifact) {
            return notFound('Artifact not found');
        }
        const viewable = await loadViewableConversation(ctx, shareToken
            ? { shareToken }
            : { conversationId: artifact.question.conversationId });
        if ('statusCode' in viewable) {
            return viewable;
        }
        if (viewable.conversation.id !== artifact.question.conversationId) {
            return notFound('Artifact not found');
        }
        return {
            name: artifact.name,
            mimeType: artifact.mimeType,
            content: await readArtifactContent(artifact),
        };
    }));

/**
 * Enables link sharing (creating a token if needed), resets the token, or disables sharing.
 */
export const updateConversationSharing = (conversationId: string, action: 'enable' | 'reset' | 'disable') => sew(() =>
    withOptionalAuth(async (ctx) => {
        const denied = await checkDeepSearchAccess(ctx, 'read');
        if (denied) {
            return denied;
        }
        if (action !== 'disable' && !getDeepSearchSettings(ctx.org).sharingEnabled) {
            return {
                statusCode: StatusCodes.FORBIDDEN,
                errorCode: ErrorCode.DEEPSEARCH_SHARING_DISABLED,
                message: 'Conversation sharing is disabled on this instance.',
            } satisfies ServiceError;
        }
        const conversation = await loadOwnedConversation(ctx, conversationId);
        if ('statusCode' in conversation) {
            return conversation;
        }

        const shareToken = action === 'disable'
            ? null
            : action === 'reset' || !conversation.shareToken
                ? randomBytes(24).toString('base64url')
                : conversation.shareToken;

        await ctx.prisma.deepSearchConversation.update({
            where: { id: conversationId },
            data: { shareToken },
        });
        await audit(ctx, action === 'reset' ? 'deepsearch.share_reset' : action === 'enable' ? 'deepsearch.shared' : 'deepsearch.unshared', conversationId);

        return { shareUrl: shareToken ? getShareUrl(shareToken) : undefined };
    }));

/**
 * Authorizes following a question's progress. Returns the current snapshot and
 * a check for later snapshots: viewers other than the owner lose access as
 * soon as the research touches a repository they cannot access.
 */
export const openQuestionStream = (
    { conversationId, questionId, shareToken }: { conversationId: string, questionId: string, shareToken?: string },
) => sew(() =>
    withOptionalAuth(async (ctx): Promise<{ snapshot: QuestionSnapshot, canView: (snapshot: QuestionSnapshot) => Promise<boolean> } | ServiceError> => {
        const denied = await checkDeepSearchAccess(ctx, 'read');
        if (denied) {
            return denied;
        }
        const result = await loadViewableConversation(ctx, { conversationId, shareToken });
        if ('statusCode' in result) {
            return result;
        }
        const question = result.conversation.questions.find((question) => question.id === questionId);
        if (!question) {
            return notFound('Question not found');
        }

        const checked = new Set<string>();
        const canView = async (snapshot: QuestionSnapshot) => {
            if (result.isOwner) {
                return true;
            }
            const unchecked = getLedgerRepos(snapshot.sources ?? []).filter((repo) => !checked.has(repo));
            if (unchecked.length === 0) {
                return true;
            }
            if (await checkViewerRepoAccess(ctx, { repoNames: unchecked })) {
                return false;
            }
            unchecked.forEach((repo) => checked.add(repo));
            return true;
        };

        const snapshot = await getSnapshotFromQuestion(question);
        if (!await canView(snapshot)) {
            return repoAccessDenied();
        }
        return { snapshot, canView };
    }));
