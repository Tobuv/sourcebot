import 'server-only';
import { randomBytes } from "crypto";
import { ChatVisibility, Prisma } from "@sourcebot/db";
import { createLogger } from "@sourcebot/shared";
import { __unsafePrisma } from "@/prisma";
import { convertLegacyChat } from "./convertLegacyChat";

const logger = createLogger('deepsearch-legacy-chat-migration');

const BATCH_SIZE = 50;

/**
 * Copies Ask chats into Deep Search conversations. Safe to run on every start
 * and from several processes at once: a chat is copied only once (the
 * conversation's `legacyChatId` is unique), and the Ask tables are left as is.
 *
 * - Public chats get a share link (only usable once link sharing is enabled).
 * - Users a chat was shared with keep their access.
 * - Attachments are dropped; only the question text is kept.
 * - Chats without questions, and private chats of anonymous users (nobody
 *   could open them any more), are skipped.
 */
export const migrateLegacyChats = async () => {
    let migrated = 0;
    let skipped = 0;

    // Only ids are loaded up front: message bodies can be large.
    const migratedChatIds = new Set((await __unsafePrisma.deepSearchConversation.findMany({
        where: { legacyChatId: { not: null } },
        select: { legacyChatId: true },
    })).map((conversation) => conversation.legacyChatId as string));
    const pendingChatIds = (await __unsafePrisma.chat.findMany({ select: { id: true }, orderBy: { createdAt: 'asc' } }))
        .map((chat) => chat.id)
        .filter((id) => !migratedChatIds.has(id));

    for (let offset = 0; offset < pendingChatIds.length; offset += BATCH_SIZE) {
        const chats = await __unsafePrisma.chat.findMany({
            where: { id: { in: pendingChatIds.slice(offset, offset + BATCH_SIZE) } },
            include: { sharedWith: { select: { userId: true } } },
        });

        for (const chat of chats) {
            const isPublic = chat.visibility === ChatVisibility.PUBLIC;
            const converted = convertLegacyChat(chat);
            if (!converted || (!chat.createdById && !isPublic)) {
                skipped++;
                continue;
            }

            const repoNames = [...new Set(converted.questions.flatMap((question) => question.repoNames))];
            const repoIdsByName = new Map(
                repoNames.length === 0 ? [] : (await __unsafePrisma.repo.findMany({
                    where: { orgId: chat.orgId, name: { in: repoNames } },
                    select: { id: true, name: true },
                })).map((repo) => [repo.name, repo.id]),
            );

            try {
                await __unsafePrisma.deepSearchConversation.create({
                    data: {
                        legacyChatId: chat.id,
                        title: converted.title,
                        orgId: chat.orgId,
                        createdById: chat.createdById,
                        searchScopes: converted.searchScopes as unknown as Prisma.InputJsonValue,
                        shareToken: isPublic ? randomBytes(24).toString('base64url') : null,
                        createdAt: chat.createdAt,
                        updatedAt: chat.updatedAt,
                        sharedWith: {
                            create: chat.sharedWith.map(({ userId }) => ({ userId })),
                        },
                        questions: {
                            create: converted.questions.map((question) => ({
                                index: question.index,
                                text: question.text,
                                mentions: question.mentions as unknown as Prisma.InputJsonValue,
                                state: question.state,
                                errorCode: question.errorCode,
                                errorMessage: question.errorMessage,
                                answer: question.answer,
                                messages: question.messages as unknown as Prisma.InputJsonValue,
                                sources: question.sources as unknown as Prisma.InputJsonValue,
                                referencedRepoIds: question.repoNames
                                    .map((name) => repoIdsByName.get(name))
                                    .filter((id): id is number => id !== undefined),
                                stepCount: question.stepCount,
                                inputTokens: question.inputTokens,
                                outputTokens: question.outputTokens,
                                askedById: chat.createdById,
                                createdAt: chat.createdAt,
                                startedAt: chat.createdAt,
                                finishedAt: chat.updatedAt,
                            })),
                        },
                    },
                });
                migrated++;
            } catch (error) {
                // Another process migrated the chat first.
                if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
                    continue;
                }
                throw error;
            }
        }
    }

    if (migrated > 0) {
        logger.info(`Migrated ${migrated} Ask chat(s) to Deep Search; skipped ${skipped}.`);
    } else if (skipped > 0) {
        logger.debug(`No Ask chats to migrate; skipped ${skipped}.`);
    }
    return { migrated, skipped };
};
