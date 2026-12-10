'use client';

import { useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { SearchScopeSelector } from "@/features/deepSearch/components/composer/searchScopeSelector";
import type { SearchScope } from "@/features/deepSearch/message/types";
import { updateDeepSearchDefaultScopes } from "@/features/deepSearch/preferences/actions";
import type { RepositoryQuery, SearchContextQuery } from "@/lib/types";
import { useAdminAction } from "./useAdminAction";

const scopeKey = (scopes: SearchScope[]) => scopes.map((scope) => `${scope.type}:${scope.value}`).sort().join('\n');

export type DeepSearchPreferencesData = {
    defaultScopes: SearchScope[];
    repos: RepositoryQuery[];
    searchContexts: SearchContextQuery[];
};

export const PreferencesSettings = ({ data }: { data: DeepSearchPreferencesData }) => {
    const t = useTranslations('deepSearchSettings');
    const { run, isPending } = useAdminAction();
    const [scopes, setScopes] = useState(data.defaultScopes);
    const [isOpen, setIsOpen] = useState(false);
    const isDirty = useMemo(() => scopeKey(scopes) !== scopeKey(data.defaultScopes), [scopes, data.defaultScopes]);

    return (
        <div className="flex flex-col gap-2">
            <div className="flex flex-col gap-1">
                <h4 className="font-medium text-sm">{t('defaultScopesTitle')}</h4>
                <p className="text-sm text-muted-foreground">{t('defaultScopesDescription')}</p>
            </div>
            <div className="flex flex-row flex-wrap items-center justify-between gap-2 rounded-md border px-2 py-1.5">
                <SearchScopeSelector
                    repos={data.repos}
                    searchContexts={data.searchContexts}
                    selectedSearchScopes={scopes}
                    onSelectedSearchScopesChange={setScopes}
                    isOpen={isOpen}
                    onOpenChanged={setIsOpen}
                    aria-label={t('defaultScopesTitle')}
                />
                <div className="flex flex-row gap-2 ml-auto">
                    {isDirty && (
                        <Button variant="outline" size="sm" disabled={isPending} onClick={() => setScopes(data.defaultScopes)}>{t('cancel')}</Button>
                    )}
                    <Button
                        size="sm"
                        disabled={!isDirty || isPending}
                        onClick={() => run(() => updateDeepSearchDefaultScopes(scopes), t('defaultScopesSaved'))}
                    >
                        {t('save')}
                    </Button>
                </div>
            </div>
            <p className="text-xs text-muted-foreground">
                {scopes.length === 0 ? t('defaultScopesAll') : t('defaultScopesHint')}
            </p>
        </div>
    );
};
