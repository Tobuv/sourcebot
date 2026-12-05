import { sew } from "@/middleware/sew";
import { createMessageStream } from "@/features/chat/agent";
import { additionalChatRequestParamsSchema } from "@/features/chat/types";
import { textAttachmentSchema, validateAttachments } from "@/features/chat/attachments";
import { getAttachmentLimits } from "@/features/chat/attachmentLimits.server";
import { imageAttachmentSchema, validateImageAttachments } from "@/features/chat/imageAttachments";
import { getVisibleSkills } from "@/features/chat/skills/skills.server";
import { getLanguageModelKey } from "@/features/chat/utils";
import { getAISDKLanguageModelAndOptions, getConfiguredLanguageModels, isOwnerOfChat, updateChatMessages } from "@/features/chat/utils.server";
import { apiHandler } from "@/lib/apiHandler";
import { ErrorCode } from "@/lib/errorCodes";
import { notFound, requestBodySchemaValidationError, ServiceError, serviceErrorResponse } from "@/lib/serviceError";
import { isServiceError } from "@/lib/utils";
import { isSweepEnabled } from "@/features/sweep/sweep.server";
import { withOptionalAuth } from "@/middleware/withAuth";
import * as Sentry from "@sentry/nextjs";
import { createLogger } from "@sourcebot/shared";
import {
    createUIMessageStreamResponse
} from "ai";
import { StatusCodes } from "http-status-codes";
import { NextRequest } from "next/server";
import { z } from "zod";

const logger = createLogger('chat-api');

const chatRequestSchema = z.object({
    messages: z.array(z.any()),
    id: z.string(),
    ...additionalChatRequestParamsSchema.shape,
})

export const POST = apiHandler(async (req: NextRequest) => {
    const requestBody = await req.json();
    const parsed = await chatRequestSchema.safeParseAsync(requestBody);
    if (!parsed.success) {
        return serviceErrorResponse(requestBodySchemaValidationError(parsed.error));
    }

    const { messages, id, selectedSearchScopes, languageModel: _languageModel, mode } = parsed.data;

    // Validate attachments on the latest message (earlier messages were validated when they were sent).
    const latestMessage = messages[messages.length - 1];
    const attachmentsResult = z.array(textAttachmentSchema).safeParse(
        (Array.isArray(latestMessage?.parts) ? latestMessage.parts : [])
            .filter((part: { type?: string }) => part?.type === 'data-attachment')
            .map((part: { data?: unknown }) => part.data)
    );
    if (!attachmentsResult.success) {
        return serviceErrorResponse(requestBodySchemaValidationError(attachmentsResult.error));
    }
    const attachmentLimits = await getAttachmentLimits();
    const attachmentsError = validateAttachments(attachmentsResult.data, attachmentLimits);
    if (attachmentsError) {
        return serviceErrorResponse({
            statusCode: StatusCodes.BAD_REQUEST,
            errorCode: ErrorCode.INVALID_REQUEST_BODY,
            message: attachmentsError,
        });
    }

    const imagesResult = z.array(imageAttachmentSchema).safeParse(
        (Array.isArray(latestMessage?.parts) ? latestMessage.parts : [])
            .filter((part: { type?: string }) => part?.type === 'data-image')
            .map((part: { data?: unknown }) => part.data)
    );
    if (!imagesResult.success) {
        return serviceErrorResponse(requestBodySchemaValidationError(imagesResult.error));
    }
    const imagesError = validateImageAttachments(imagesResult.data, attachmentLimits);
    if (imagesError) {
        return serviceErrorResponse({
            statusCode: StatusCodes.BAD_REQUEST,
            errorCode: ErrorCode.INVALID_REQUEST_BODY,
            message: imagesError,
        });
    }
    // @note: a bit of type massaging is required here since the
    // zod schema does not enum on `model` or `provider`.
    // @see: chat/types.ts
    const languageModel = _languageModel;

    const response = await sew(() =>
        withOptionalAuth(async ({ org, user, prisma }) => {
            // Validate that the chat exists.
            const chat = await prisma.chat.findUnique({
                where: {
                    orgId: org.id,
                    id,
                },
            });

            if (!chat) {
                return notFound();
            }

            // Check ownership - only the owner can send messages
            const isOwner = await isOwnerOfChat(chat, user);
            if (!isOwner) {
                return {
                    statusCode: StatusCodes.FORBIDDEN,
                    errorCode: ErrorCode.INSUFFICIENT_PERMISSIONS,
                    message: 'Only the owner of a chat can send messages.',
                } satisfies ServiceError;
            }

            // From the language model ID, attempt to find the
            // corresponding config in `config.json`.
            const languageModelConfig =
                (await getConfiguredLanguageModels())
                    .find((model) => getLanguageModelKey(model) === getLanguageModelKey(languageModel));

            if (!languageModelConfig) {
                return {
                    statusCode: StatusCodes.BAD_REQUEST,
                    errorCode: ErrorCode.INVALID_REQUEST_BODY,
                    message: `Language model ${languageModel.model} is not configured.`,
                } satisfies ServiceError;
            }

            const supportsImageInput = languageModelConfig.imageInput === true;
            if (!supportsImageInput && imagesResult.data.length > 0) {
                return {
                    statusCode: StatusCodes.BAD_REQUEST,
                    errorCode: ErrorCode.INVALID_REQUEST_BODY,
                    message: `Language model ${languageModelConfig.displayName ?? languageModelConfig.model} does not accept images.`,
                } satisfies ServiceError;
            }

            const { model, providerOptions, temperature } = await getAISDKLanguageModelAndOptions(languageModelConfig);

            const expandedRepos = (await Promise.all(selectedSearchScopes.map(async (scope) => {
                if (scope.type === 'repo') return [scope.value];
                if (scope.type === 'reposet') {
                    const reposet = await prisma.searchContext.findFirst({
                        where: { orgId: org.id, name: scope.value },
                        include: { repos: true }
                    });
                    return reposet ? reposet.repos.map(r => r.name) : [];
                }
                return [];
            }))).flat();

            const skills = (await getVisibleSkills({ prisma, orgId: org.id, userId: user?.id }))
                .map(({ id, name, description, instructions, autoInvoke }) => ({ id, name, description, instructions, autoInvoke }));

            const stream = await createMessageStream({
                chatId: id,
                messages,
                skills,
                supportsImageInput,
                metadata: {
                    selectedSearchScopes,
                },
                selectedRepos: expandedRepos,
                model,
                modelName: languageModelConfig.displayName ?? languageModelConfig.model,
                modelProviderOptions: providerOptions,
                modelTemperature: temperature,
                // Sweep mode requires a signed-in user (sweeps are owned by users).
                sweep: mode === 'sweep' && user && isSweepEnabled() ? {
                    chatId: id,
                    selectedRepos: expandedRepos,
                    user,
                    org,
                    prisma,
                } : undefined,
                onFinish: async ({ messages }) => {
                    await updateChatMessages({ chatId: id, messages, prisma });
                },
                onError: (error: unknown) => {
                    logger.error(error);
                    Sentry.captureException(error);

                    if (error == null) {
                        return 'unknown error';
                    }

                    if (typeof error === 'string') {
                        return error;
                    }

                    if (error instanceof Error) {
                        return error.message;
                    }

                    return JSON.stringify(error);
                }
            });

            return createUIMessageStreamResponse({
                stream,
            });
        })
    )

    if (isServiceError(response)) {
        return serviceErrorResponse(response);
    }

    return response;
});
