import 'server-only';
import { randomUUID } from "crypto";
import { StatusCodes } from "http-status-codes";
import { createLogger, env } from "@sourcebot/shared";
import { sew } from "@/middleware/sew";
import { runAsUser, withOptionalAuth } from "@/middleware/withAuth";
import { ErrorCode } from "@/lib/errorCodes";
import type { ServiceError } from "@/lib/serviceError";
import type { ToolResult } from "@/features/tools/types";
import { __unsafePrisma } from "@/prisma";
import { checkDeepSearchAccess } from "../access";
import { getDeepSearchSettings } from "../settings";
import { Budget } from "../runtime/budget";
import { SourceLedger } from "../runtime/ledger";
import { resolveRunModels } from "../runtime/models";
import { describeModelError } from "../runtime/errors";
import { getLastUsedLanguageModelKey } from "../service";
import { getConfiguredLanguageModels } from "@/features/llm/models.server";
import { getLanguageModelKey } from "@/features/llm/types";
import { runCodeFinder } from "../runtime/codeFinder";
import type { RunContext } from "../runtime/context";
import type { CodeFinderInput, CodeFinderMetadata } from "./types";
import { ContextTracker } from "../runtime/contextTracker";

const logger = createLogger('deepsearch-code-finder');

/** Time limit of a code_finder call made outside of a Deep Search run. */
const STANDALONE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Runs code_finder on its own (e.g. as an MCP tool), on behalf of the caller.
 * Requires Deep Search write access; each call counts towards the caller's
 * entitlement with the configured `codeFinderUsageWeight`.
 */
export const runStandaloneCodeFinder = (input: CodeFinderInput, { source }: { source: string }) => sew(() =>
    withOptionalAuth(async (ctx): Promise<ToolResult<CodeFinderMetadata> | ServiceError> => {
        const denied = await checkDeepSearchAccess(ctx, 'write');
        if (denied) {
            return denied;
        }
        const user = ctx.user!;

        // Fail early (and clearly) when the repository does not exist or is not visible.
        const repo = await ctx.prisma.repo.findFirst({ where: { name: input.repo, orgId: ctx.org.id }, select: { id: true } });
        if (!repo) {
            return {
                statusCode: StatusCodes.NOT_FOUND,
                errorCode: ErrorCode.NOT_FOUND,
                message: `Repository "${input.repo}" was not found or you do not have access to it. Use list_repos to find repository names.`,
            };
        }

        const configured = await getConfiguredLanguageModels();
        const models = await resolveRunModels(await getLastUsedLanguageModelKey(ctx, configured.map(getLanguageModelKey)));
        if (!models) {
            return {
                statusCode: StatusCodes.BAD_REQUEST,
                errorCode: ErrorCode.INVALID_REQUEST_BODY,
                message: 'No language model is configured for Deep Search.',
            };
        }

        const runCtx: RunContext = {
            questionId: `code-finder-${randomUUID()}`,
            userId: user.id,
            orgId: ctx.org.id,
            scopeRepos: [],
            models,
            abortSignal: AbortSignal.timeout(STANDALONE_TIMEOUT_MS),
            budget: new Budget({
                maxSteps: env.DEEPSEARCH_MAX_STEP_COUNT,
                maxTokens: env.DEEPSEARCH_MAX_TOKENS,
                maxDurationMs: STANDALONE_TIMEOUT_MS,
                answerThreshold: env.DEEPSEARCH_ANSWER_PHASE_THRESHOLD,
            }),
            ledger: new SourceLedger(),
            toolCache: new Map(),
            subagentCalls: { count: 0 },
            contextTracker: new ContextTracker(),
        };

        try {
            // The sub-agent may outlive the request's auth context (e.g. on a
            // streamed MCP response), so bind the caller's identity explicitly.
            return await runAsUser({ userId: user.id }, () => runCodeFinder(input, runCtx));
        } catch (error) {
            logger.error('code_finder failed', error);
            return {
                statusCode: StatusCodes.BAD_GATEWAY,
                errorCode: ErrorCode.UNEXPECTED_ERROR,
                message: describeModelError(error),
            };
        } finally {
            const { inputTokens, cachedInputTokens, outputTokens } = runCtx.budget.usage;
            await __unsafePrisma.deepSearchUsageEvent.create({
                data: {
                    orgId: ctx.org.id,
                    userId: user.id,
                    kind: 'code_finder',
                    source,
                    // Like questions that never ran, a call that failed before using the model does not count.
                    weight: inputTokens + outputTokens > 0 ? getDeepSearchSettings(ctx.org).codeFinderUsageWeight : 0,
                    inputTokens,
                    cachedInputTokens,
                    outputTokens,
                    modelKey: models.fast.key,
                },
            }).catch((error) => logger.error('Failed to record code_finder usage', error));
        }
    }));
