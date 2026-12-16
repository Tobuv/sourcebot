'use client';

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import { useLocalStorage } from "usehooks-ts";
import { useLocale, useTranslations } from "next-intl";
import { getIntlLocale } from "@/i18n/dateLocale";
import { useToast } from "@/components/hooks/use-toast";
import type { LanguageModelInfo, SearchScope } from "@/features/deepSearch/message/types";
import { getLanguageModelKey } from "@/features/llm/types";
import { useSelectedLanguageModel } from "@/features/deepSearch/components/composer/useSelectedLanguageModel";
import { RepositoryQuery, SearchContextQuery } from "@/lib/types";
import { cn, isServiceError } from "@/lib/utils";
import { createDeepSearchConversation } from "../client";
import { SearchModeSelector } from "@/app/(app)/components/searchModeSelector";
import type { EntitlementUsage } from "../access";
import { ComposerSubmission, DeepSearchComposer } from "./deepSearchComposer";
import { getStartErrorReason } from "./startErrorMessage";

const SELECTED_SCOPES_STORAGE_KEY = 'deepSearchSelectedSearchScopes';

interface NewConversationProps {
    languageModels: LanguageModelInfo[];
    repos: RepositoryQuery[];
    searchContexts: SearchContextQuery[];
    canWrite: boolean;
    /** Whether the viewer may ask in deep mode. */
    canUseDeepMode?: boolean;
    /** Restricts the conversation to these scopes; the scope selector is read-only. */
    fixedSearchScopes?: SearchScope[];
    /** Called instead of creating the conversation when the viewer must sign in first. */
    onSignInRequired?: () => void;
    /** The viewer's quota usage, shown below the composer. */
    usage?: EntitlementUsage;
    /**
     * The viewer's default scopes. When set, every new conversation starts
     * with them and changes are not remembered; otherwise the last selection is.
     */
    defaultSearchScopes?: SearchScope[];
}

export const NewConversation = ({ languageModels, repos, searchContexts, canWrite, canUseDeepMode = false, fixedSearchScopes, onSignInRequired, usage, defaultSearchScopes }: NewConversationProps) => {
    const t = useTranslations('deepSearch');
    const intlLocale = getIntlLocale(useLocale());
    const router = useRouter();
    const { toast } = useToast();
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [storedSearchScopes, setStoredSearchScopes] = useLocalStorage<SearchScope[]>(
        SELECTED_SCOPES_STORAGE_KEY,
        [],
        { initializeWithValue: false },
    );
    const hasDefaultScopes = !!defaultSearchScopes && defaultSearchScopes.length > 0;
    const [scopesFromDefault, setScopesFromDefault] = useState<SearchScope[]>(defaultSearchScopes ?? []);
    const selectedSearchScopes = fixedSearchScopes ?? (hasDefaultScopes ? scopesFromDefault : storedSearchScopes);
    const onSelectedSearchScopesChange = hasDefaultScopes ? setScopesFromDefault : setStoredSearchScopes;
    const { selectedLanguageModel } = useSelectedLanguageModel({ languageModels });

    const onSubmit = useCallback(async ({ question, mentions, mode }: ComposerSubmission) => {
        if (onSignInRequired) {
            onSignInRequired();
            return false;
        }
        if (!selectedLanguageModel) {
            toast({ description: t('noModelSelected'), variant: 'destructive' });
            return false;
        }
        setIsSubmitting(true);
        const result = await createDeepSearchConversation({
            question,
            mentions,
            searchScopes: selectedSearchScopes,
            languageModelKey: getLanguageModelKey(selectedLanguageModel),
            mode,
        });
        if (isServiceError(result)) {
            setIsSubmitting(false);
            toast({ description: t('createFailed', { reason: getStartErrorReason(t, result, intlLocale, usage) }), variant: 'destructive' });
            // The viewer's usage may be stale (e.g. a run started in another tab).
            router.refresh();
            return false;
        }
        // Keep the spinner while navigating to the conversation.
        router.push(`/deepsearch/${result.id}`);
        return true;
    }, [onSignInRequired, selectedLanguageModel, selectedSearchScopes, router, toast, t, intlLocale, usage]);

    return (
        <div className="w-full flex flex-col gap-2">
            <DeepSearchComposer
                languageModels={languageModels}
                repos={repos}
                searchContexts={searchContexts}
                selectedSearchScopes={selectedSearchScopes}
                onSelectedSearchScopesChange={fixedSearchScopes ? undefined : onSelectedSearchScopesChange}
                showToolbar
                toolbarEnd={<SearchModeSelector searchMode="agentic" className="ml-auto" />}
                onSubmit={onSubmit}
                isSubmitting={isSubmitting}
                isDisabled={!canWrite}
                canUseDeepMode={canUseDeepMode}
            />
            <div className="flex flex-row justify-between gap-4 text-xs text-muted-foreground">
                <p>{canWrite ? t('composerHint') : t('readOnlyAccess')}</p>
                {canWrite && usage && (
                    <p className={cn("flex-shrink-0", usage.used >= usage.limit && "text-destructive font-medium")}>
                        {t('quotaUsage', { used: usage.used, limit: usage.limit, window: t(`quotaWindow.${usage.window}`) })}
                    </p>
                )}
            </div>
        </div>
    );
};
