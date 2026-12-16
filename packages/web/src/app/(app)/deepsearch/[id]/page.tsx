import { Metadata } from "next";
import { notFound } from "next/navigation";
import { StatusCodes } from "http-status-codes";
import { getTranslations } from "next-intl/server";
import { auth } from "@/auth";
import { getRepos, getSearchContexts } from "@/actions";
import { getConfiguredLanguageModelsInfo } from "@/features/llm/models.server";
import { getConversation, getDeepSearchViewerAccess } from "@/features/deepSearch/service";
import { DeepSearchThread } from "@/features/deepSearch/components/deepSearchThread";
import { ShareConversationPopover } from "@/features/deepSearch/components/shareConversationPopover";
import { ServiceErrorException } from "@/lib/serviceError";
import { isServiceError } from "@/lib/utils";
import { ErrorCode } from "@/lib/errorCodes";
import { TopBar } from "../../components/topBar";
import { DeepSearchNotice } from "../components/deepSearchNotice";

interface PageProps {
    params: Promise<{ id: string }>;
}

export const generateMetadata = async ({ params }: PageProps): Promise<Metadata> => {
    const { id } = await params;
    const t = await getTranslations('deepSearch');
    // Only the viewer's own access is used, so private titles are never leaked.
    const conversation = await getConversation({ conversationId: id });
    const title = !isServiceError(conversation) && conversation.title ? conversation.title : t('title');
    return { title };
};

export default async function Page({ params }: PageProps) {
    const { id } = await params;
    const t = await getTranslations('deepSearch');
    const session = await auth();

    const [access, conversation] = await Promise.all([
        getDeepSearchViewerAccess(),
        getConversation({ conversationId: id }, { includeMessages: true }),
    ]);
    if (isServiceError(access)) {
        throw new ServiceErrorException(access);
    }

    if (isServiceError(conversation)) {
        if (conversation.statusCode === StatusCodes.NOT_FOUND) {
            return notFound();
        }
        if (conversation.statusCode === StatusCodes.UNAUTHORIZED || conversation.statusCode === StatusCodes.FORBIDDEN) {
            return (
                <div className="flex flex-col h-screen w-screen">
                    <TopBar homePath="/deepsearch" session={session} />
                    <div className="flex justify-center p-10">
                        <div className="w-full max-w-[640px]">
                            <DeepSearchNotice
                                title={t('noAccessTitle')}
                                description={conversation.errorCode === ErrorCode.DEEPSEARCH_REPO_ACCESS_DENIED ? t('noRepoAccess') : conversation.message}
                                action={session ? undefined : { label: t('signIn'), href: `/login?callbackUrl=${encodeURIComponent(`/deepsearch/${id}`)}` }}
                            />
                        </div>
                    </div>
                </div>
            );
        }
        throw new ServiceErrorException(conversation);
    }

    const canAskFollowUp = conversation.isOwner && access.write;
    const [languageModels, repos, searchContexts] = canAskFollowUp
        ? await Promise.all([getConfiguredLanguageModelsInfo(), getRepos(), getSearchContexts()])
        : [[], [], []];
    if (isServiceError(repos)) {
        throw new ServiceErrorException(repos);
    }
    if (isServiceError(searchContexts)) {
        throw new ServiceErrorException(searchContexts);
    }

    return (
        <div className="flex flex-col h-screen w-screen">
            <TopBar
                homePath="/deepsearch"
                session={session}
                centerContent={
                    <span className="text-sm font-medium truncate max-w-[50vw]" title={conversation.title}>
                        {conversation.title ?? t('untitled')}
                    </span>
                }
                actions={conversation.isOwner ? (
                    <ShareConversationPopover
                        conversationId={conversation.id}
                        initialShareUrl={conversation.shareUrl}
                        sharingEnabled={access.sharingEnabled}
                    />
                ) : undefined}
            />
            <div className="flex flex-col flex-1 min-h-0">
                <DeepSearchThread
                    conversation={conversation}
                    languageModels={languageModels}
                    repos={repos.filter((repo) => repo.indexedAt !== undefined)}
                    searchContexts={searchContexts}
                    canAskFollowUp={canAskFollowUp}
                    canUseDeepMode={canAskFollowUp && access.deep}
                />
            </div>
        </div>
    );
}
