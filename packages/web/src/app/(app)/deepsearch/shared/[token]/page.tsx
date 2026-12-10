import { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { StatusCodes } from "http-status-codes";
import { getTranslations } from "next-intl/server";
import { auth } from "@/auth";
import { getConversation } from "@/features/deepSearch/service";
import { DeepSearchThread } from "@/features/deepSearch/components/deepSearchThread";
import { ServiceErrorException } from "@/lib/serviceError";
import { isServiceError } from "@/lib/utils";
import { ErrorCode } from "@/lib/errorCodes";
import { TopBar } from "../../../components/topBar";
import { DeepSearchNotice } from "../../components/deepSearchNotice";

interface PageProps {
    params: Promise<{ token: string }>;
}

export const generateMetadata = async ({ params }: PageProps): Promise<Metadata> => {
    const { token } = await params;
    const t = await getTranslations('deepSearch');
    const conversation = await getConversation({ shareToken: token });
    const title = !isServiceError(conversation) && conversation.title ? conversation.title : t('title');
    return { title };
};

/**
 * A read-only view of a conversation opened through its share link.
 */
export default async function Page({ params }: PageProps) {
    const { token } = await params;
    const t = await getTranslations('deepSearch');
    const session = await auth();

    const conversation = await getConversation({ shareToken: token }, { includeMessages: true });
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
                                action={session ? undefined : { label: t('signIn'), href: `/login?callbackUrl=${encodeURIComponent(`/deepsearch/shared/${token}`)}` }}
                            />
                        </div>
                    </div>
                </div>
            );
        }
        throw new ServiceErrorException(conversation);
    }

    // Owners get the full, editable view.
    if (conversation.isOwner) {
        redirect(`/deepsearch/${conversation.id}`);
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
                actions={<span className="text-xs text-muted-foreground border rounded-full px-2 py-0.5">{t('sharedBadge')}</span>}
            />
            <div className="flex flex-col flex-1 min-h-0">
                <DeepSearchThread
                    conversation={conversation}
                    languageModels={[]}
                    repos={[]}
                    searchContexts={[]}
                    canAskFollowUp={false}
                    shareToken={token}
                />
            </div>
        </div>
    );
}
