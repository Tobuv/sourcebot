'use client';

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { DeepSearchGuidanceData, updateDeepSearchGuidance } from "@/features/deepSearch/guidance/actions";
import { GUIDANCE_MAX_LENGTH } from "@/features/deepSearch/guidance/constants";
import { getIntlLocale } from "@/i18n/dateLocale";
import { cn } from "@/lib/utils";
import { useAdminAction } from "./useAdminAction";

const GuidanceEditor = ({ scope, title, description, initial, updatedAt, readOnly }: {
    scope: 'workspace' | 'user';
    title: string;
    description: string;
    initial: string;
    updatedAt?: Date;
    readOnly?: boolean;
}) => {
    const t = useTranslations('deepSearchSettings');
    const locale = getIntlLocale(useLocale());
    const { run, isPending } = useAdminAction();
    const [content, setContent] = useState(initial);
    const isDirty = content !== initial;
    const isTooLong = content.length > GUIDANCE_MAX_LENGTH;

    return (
        <div className="flex flex-col gap-2">
            <div className="flex flex-col gap-1">
                <h4 className="font-medium text-sm">{title}</h4>
                <p className="text-sm text-muted-foreground">{description}</p>
            </div>
            {readOnly ? (
                initial.trim()
                    ? <pre className="text-sm whitespace-pre-wrap rounded-md border bg-muted/40 p-3 font-sans">{initial}</pre>
                    : <p className="text-sm text-muted-foreground border rounded-md p-3">{t('guidanceEmpty')}</p>
            ) : (
                <>
                    <Textarea
                        value={content}
                        onChange={(event) => setContent(event.target.value)}
                        placeholder={t(scope === 'workspace' ? 'guidanceWorkspacePlaceholder' : 'guidanceUserPlaceholder')}
                        className="min-h-[180px] font-mono text-sm"
                        aria-label={title}
                    />
                    <div className="flex flex-row items-center justify-between gap-4">
                        <span className={cn("text-xs text-muted-foreground", isTooLong && "text-destructive")}>
                            {t('guidanceLength', { length: content.length, max: GUIDANCE_MAX_LENGTH })}
                            {updatedAt && !isDirty && ` · ${t('guidanceUpdatedAt', { date: new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(updatedAt)) })}`}
                        </span>
                        <div className="flex flex-row gap-2">
                            {isDirty && (
                                <Button variant="outline" size="sm" disabled={isPending} onClick={() => setContent(initial)}>{t('cancel')}</Button>
                            )}
                            <Button
                                size="sm"
                                disabled={!isDirty || isTooLong || isPending}
                                onClick={() => run(() => updateDeepSearchGuidance({ scope, content }), t('guidanceSaved'))}
                            >
                                {t('save')}
                            </Button>
                        </div>
                    </div>
                </>
            )}
        </div>
    );
};

export const GuidanceSettings = ({ data }: { data: DeepSearchGuidanceData }) => {
    const t = useTranslations('deepSearchSettings');
    return (
        <div className="flex flex-col gap-8">
            <p className="text-sm text-muted-foreground">{t('guidanceIntro')}</p>
            {data.global && (
                <div className="flex flex-col gap-2">
                    <div className="flex flex-col gap-1">
                        <h4 className="font-medium text-sm">{t('guidanceGlobalTitle')}</h4>
                        <p className="text-sm text-muted-foreground">{t('guidanceGlobalDescription')}</p>
                    </div>
                    <pre className="text-sm whitespace-pre-wrap rounded-md border bg-muted/40 p-3 font-sans">{data.global}</pre>
                </div>
            )}
            <GuidanceEditor
                // Re-mount after saving so the editor starts from the saved text.
                key={`workspace-${data.workspace?.updatedAt ?? 'none'}`}
                scope="workspace"
                title={t('guidanceWorkspaceTitle')}
                description={t(data.canEditWorkspace ? 'guidanceWorkspaceDescription' : 'guidanceWorkspaceReadOnlyDescription')}
                initial={data.workspace?.content ?? ''}
                updatedAt={data.workspace?.updatedAt}
                readOnly={!data.canEditWorkspace}
            />
            <GuidanceEditor
                key={`user-${data.user?.updatedAt ?? 'none'}`}
                scope="user"
                title={t('guidanceUserTitle')}
                description={t('guidanceUserDescription')}
                initial={data.user?.content ?? ''}
                updatedAt={data.user?.updatedAt}
            />
        </div>
    );
};
