import 'server-only';
import { Prisma } from "@sourcebot/db";
import type { LanguageModel } from "@sourcebot/schemas/v3/languageModel.type";
import { createLogger } from "@sourcebot/shared";
import { __unsafePrisma } from "@/prisma";
import { FILE_REFERENCE_REGEX } from "@/features/deepSearch/message/constants";
import { parseReferenceRepo } from "@/features/deepSearch/message/utils";
import { getAnswerText, truncateTitle } from "./answer";
import { generateTitleFromMessage } from "@/features/llm/models.server";
import type { DeepSearchMessage } from "../types";
import type { Budget } from "./budget";
import { getRunProgress, type SnapshotPublisher } from "./events";
import type { SourceLedger } from "./ledger";

const logger = createLogger('deepsearch-finalize');

export type ReferenceCheck = {
    total: number;
    unresolved: { repo: string, path: string }[];
};

/**
 * Checks that every `@file:{repo::path}` reference in the answer points to a
 * file the agent has actually seen.
 */
export { getAnswerText };

export const checkReferences = (answer: string, ledger: SourceLedger): ReferenceCheck => {
    // `repo@revision::path` cites a file on another branch, tag or commit.
    const references = [...answer.matchAll(new RegExp(FILE_REFERENCE_REGEX))].map((match) => ({ repo: parseReferenceRepo(match[1]).repo, path: match[2] }));
    const unresolved = references.filter((reference) => !ledger.hasFile(reference.repo, reference.path));
    return { total: references.length, unresolved };
};

const resolveRepoIds = async (repoNames: string[], orgId: number) => {
    if (repoNames.length === 0) {
        return [];
    }
    const repos = await __unsafePrisma.repo.findMany({
        where: { orgId, name: { in: repoNames } },
        select: { id: true },
    });
    return repos.map((repo) => repo.id);
};

export const finalizeQuestion = async ({
    questionId,
    conversationId,
    isFirstQuestion,
    questionText,
    message,
    ledger,
    budget,
    modelKey,
    fastModelConfig,
    errorMessage,
    publisher,
}: {
    questionId: string;
    conversationId: string;
    isFirstQuestion: boolean;
    questionText: string;
    message: DeepSearchMessage;
    ledger: SourceLedger;
    budget: Budget;
    modelKey: string;
    fastModelConfig: LanguageModel;
    errorMessage?: string;
    publisher: SnapshotPublisher;
}) => {
    const answer = getAnswerText(message);
    const conversation = await __unsafePrisma.deepSearchConversation.findUniqueOrThrow({
        where: { id: conversationId },
        select: { orgId: true },
    });

    const referencedRepoIds = await resolveRepoIds(ledger.repos, conversation.orgId);

    if (answer) {
        const check = checkReferences(answer, ledger);
        if (check.unresolved.length > 0) {
            logger.warn(`Question ${questionId}: ${check.unresolved.length}/${check.total} references point to files the agent has not read.`);
        }
    }

    // A run that produced no answer (e.g. a model error mid-stream) is an error.
    const tokensExceeded = budget.tokensExceeded;
    const state = answer ? 'COMPLETED' : 'ERROR';
    const errorCode = answer ? null : tokensExceeded ? 'ERROR_TOKEN_LIMIT_EXCEEDED' : 'ERROR_INTERNAL';
    const finalErrorMessage = answer ? null : (errorMessage ?? 'The agent did not produce an answer.');

    await __unsafePrisma.deepSearchQuestion.update({
        where: { id: questionId },
        data: {
            state,
            errorCode,
            errorMessage: finalErrorMessage,
            answer: answer ?? null,
            messages: [message] as unknown as Prisma.InputJsonValue,
            sources: ledger.entries as unknown as Prisma.InputJsonValue,
            referencedRepoIds,
            stepCount: budget.usage.steps,
            ...getRunProgress(budget),
            modelKey,
            finishedAt: new Date(),
        },
    });

    let title: string | undefined;
    if (isFirstQuestion && answer) {
        try {
            title = (await generateTitleFromMessage({ message: questionText, languageModelConfig: fastModelConfig })).trim().slice(0, 100);
        } catch (error) {
            logger.warn(`Failed to generate a title for question ${questionId}`, error);
        }
    }
    if (isFirstQuestion && !title) {
        // No answer or the title model failed: fall back to the question itself.
        title = truncateTitle(questionText);
    }
    await __unsafePrisma.deepSearchConversation.update({
        where: { id: conversationId },
        data: {
            updatedAt: new Date(),
            ...(title ? { title } : {}),
        },
    });

    publisher.update({
        state,
        message,
        sources: ledger.entries,
        stepCount: budget.usage.steps,
        errorCode: errorCode ?? undefined,
        errorMessage: finalErrorMessage ?? undefined,
    }, { force: true });
    await publisher.flush();
};
