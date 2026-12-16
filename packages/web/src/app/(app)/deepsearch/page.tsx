import { getDeepSearchDefaultScopes } from "@/features/deepSearch/preferences/actions";
import { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { TelescopeIcon } from "lucide-react";
import { getRepos, getSearchContexts } from "@/actions";
import { getConfiguredLanguageModelsInfo } from "@/features/llm/models.server";
import { getDeepSearchViewerAccess, listConversations } from "@/features/deepSearch/service";
import { ConversationList } from "@/features/deepSearch/components/conversationList";
import { NewConversation } from "@/features/deepSearch/components/newConversation";
import type { EntitlementUsage } from "@/features/deepSearch/access";
import { ServiceErrorException } from "@/lib/serviceError";
import { isServiceError } from "@/lib/utils";
import { NavigationMenu } from "../components/navigationMenu";
import { DeepSearchNotice } from "./components/deepSearchNotice";

export const generateMetadata = async (): Promise<Metadata> => {
    const t = await getTranslations('deepSearch');
    return { title: t('title') };
};

export default async function Page() {
    const t = await getTranslations('deepSearch');
    const access = await getDeepSearchViewerAccess();
    if (isServiceError(access)) {
        throw new ServiceErrorException(access);
    }

    const notice = !access.enabled
        ? { title: t('disabledTitle'), description: t('disabledDescription') }
        : !access.isAuthenticated
            ? { title: t('signInTitle'), description: t('signInDescription'), action: { label: t('signIn'), href: '/login?callbackUrl=%2Fdeepsearch' } }
            : !access.read
                ? { title: t('noAccessTitle'), description: t('noAccessDescription') }
                : undefined;

    return (
        <div className="flex flex-col items-center h-screen overflow-hidden">
            <NavigationMenu />
            <div className="flex flex-col items-center w-full h-full overflow-y-auto px-5 pt-10 pb-16">
                <div className="flex flex-col gap-8 w-full max-w-[860px]">
                    <div className="flex flex-col gap-1">
                        <h1 className="flex flex-row items-center gap-2 text-2xl font-semibold">
                            <TelescopeIcon className="h-6 w-6" />
                            {t('title')}
                        </h1>
                        <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
                    </div>
                    {notice ? <DeepSearchNotice {...notice} /> : <DeepSearchHome canWrite={access.write} canUseDeepMode={access.deep} usage={access.usage} />}
                </div>
            </div>
        </div>
    );
}

const DeepSearchHome = async ({ canWrite, canUseDeepMode, usage }: { canWrite: boolean, canUseDeepMode: boolean, usage?: EntitlementUsage }) => {
    const [languageModels, repos, searchContexts, history, defaultSearchScopes] = await Promise.all([
        getConfiguredLanguageModelsInfo(),
        getRepos(),
        getSearchContexts(),
        listConversations({ limit: 20 }),
        getDeepSearchDefaultScopes(),
    ]);
    if (isServiceError(repos)) {
        throw new ServiceErrorException(repos);
    }
    if (isServiceError(searchContexts)) {
        throw new ServiceErrorException(searchContexts);
    }
    if (isServiceError(history)) {
        throw new ServiceErrorException(history);
    }

    return (
        <>
            <NewConversation
                languageModels={languageModels}
                repos={repos.filter((repo) => repo.indexedAt !== undefined)}
                searchContexts={searchContexts}
                canWrite={canWrite}
                canUseDeepMode={canUseDeepMode}
                usage={usage}
                defaultSearchScopes={isServiceError(defaultSearchScopes) ? undefined : defaultSearchScopes}
            />
            <ConversationList
                initialConversations={history.conversations}
                initialNextCursor={history.nextCursor}
            />
        </>
    );
};
