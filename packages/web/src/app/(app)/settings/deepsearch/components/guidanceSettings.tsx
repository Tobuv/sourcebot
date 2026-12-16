'use client';

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { DeepSearchGuidanceData, updateDeepSearchGuidance } from "@/features/deepSearch/guidance/actions";
import { GUIDANCE_MAX_LENGTH } from "@/features/deepSearch/guidance/constants";
import { formatSource, type GuidanceSource, type SourceStatus } from "@/features/deepSearch/guidance/sources";
import { getIntlLocale } from "@/i18n/dateLocale";
import { cn } from "@/lib/utils";
import { useAdminAction } from "./useAdminAction";

/** What was read from a guidance repository: the commit, AGENTS.md, the skills and the problems. */
const SourceStatusView = ({ status }: { status?: SourceStatus }) => {
    const t = useTranslations('deepSearchSettings');
    if (!status) {
        return null;
    }
    if (status.error) {
        return <p className="text-xs text-destructive">{t('guidanceSourceError', { error: status.error })}</p>;
    }
    return (
        <div className="flex flex-col gap-1 text-xs text-muted-foreground">
            <span>
                {[
                    t('guidanceSourceLoaded', { revision: status.revision?.slice(0, 7) ?? '' }),
                    status.agentsMd
                        ? t('guidanceSourceAgentsMd', { path: status.agentsMd.path, chars: status.agentsMd.chars.toLocaleString() })
                        : t('guidanceSourceNoAgentsMd'),
                    t('guidanceSourceSkills', { count: status.skills.length, names: status.skills.map((skill) => skill.name).join(', ') }),
                ].join(' · ')}
            </span>
            {status.problems.map((problem, index) => (
                <span key={index} className="text-amber-600 dark:text-amber-400 break-all">
                    {problem.path ? `${problem.path}: ` : ''}{problem.message}
                </span>
            ))}
        </div>
    );
};

const SourceFields = ({ source, onChange, disabled }: {
    source: { repo: string, path: string, ref: string };
    onChange: (source: { repo: string, path: string, ref: string }) => void;
    disabled?: boolean;
}) => {
    const t = useTranslations('deepSearchSettings');
    return (
        <div className="grid grid-cols-1 sm:grid-cols-[2fr_1fr_1fr] gap-2">
            <Input
                value={source.repo}
                onChange={(event) => onChange({ ...source, repo: event.target.value })}
                placeholder={t('guidanceSourceRepoPlaceholder')}
                aria-label={t('guidanceSourceRepo')}
                className="font-mono text-sm"
                disabled={disabled}
            />
            <Input
                value={source.path}
                onChange={(event) => onChange({ ...source, path: event.target.value })}
                placeholder={t('guidanceSourcePathPlaceholder')}
                aria-label={t('guidanceSourcePath')}
                className="font-mono text-sm"
                disabled={disabled || !source.repo.trim()}
            />
            <Input
                value={source.ref}
                onChange={(event) => onChange({ ...source, ref: event.target.value })}
                placeholder={t('guidanceSourceRefPlaceholder')}
                aria-label={t('guidanceSourceRef')}
                className="font-mono text-sm"
                disabled={disabled || !source.repo.trim()}
            />
        </div>
    );
};

const toSourceFields = (source?: GuidanceSource) => ({ repo: source?.repo ?? '', path: source?.path ?? '', ref: source?.ref ?? '' });

const GuidanceEditor = ({ scope, title, description, initial, initialSource, sourceStatus, updatedAt, readOnly }: {
    scope: 'workspace' | 'user';
    title: string;
    description: string;
    initial: string;
    initialSource?: GuidanceSource;
    sourceStatus?: SourceStatus;
    updatedAt?: Date;
    readOnly?: boolean;
}) => {
    const t = useTranslations('deepSearchSettings');
    const locale = getIntlLocale(useLocale());
    const { run, isPending } = useAdminAction();
    const [content, setContent] = useState(initial);
    const [source, setSource] = useState(() => toSourceFields(initialSource));
    const initialFields = toSourceFields(initialSource);
    const isSourceDirty = source.repo.trim() !== initialFields.repo
        || source.path.trim() !== initialFields.path
        || source.ref.trim() !== initialFields.ref;
    const isDirty = content !== initial || isSourceDirty;
    const isTooLong = content.length > GUIDANCE_MAX_LENGTH;

    const onSave = () => run(() => updateDeepSearchGuidance({
        scope,
        content,
        source: source.repo.trim()
            ? { repo: source.repo.trim(), path: source.path.trim() || undefined, ref: source.ref.trim() || undefined }
            : null,
    }), t('guidanceSaved'));

    return (
        <div className="flex flex-col gap-2">
            <div className="flex flex-col gap-1">
                <h4 className="font-medium text-sm">{title}</h4>
                <p className="text-sm text-muted-foreground">{description}</p>
            </div>
            {readOnly ? (
                <>
                    {initial.trim()
                        ? <pre className="text-sm whitespace-pre-wrap rounded-md border bg-muted/40 p-3 font-sans">{initial}</pre>
                        : !initialSource && <p className="text-sm text-muted-foreground border rounded-md p-3">{t('guidanceEmpty')}</p>}
                    {initialSource && (
                        <div className="flex flex-col gap-1">
                            <span className="text-sm">{t('guidanceSourceReadOnly', { source: formatSource(initialSource) })}</span>
                            <SourceStatusView status={sourceStatus} />
                        </div>
                    )}
                </>
            ) : (
                <>
                    <Textarea
                        value={content}
                        onChange={(event) => setContent(event.target.value)}
                        placeholder={t(scope === 'workspace' ? 'guidanceWorkspacePlaceholder' : 'guidanceUserPlaceholder')}
                        className="min-h-[180px] font-mono text-sm"
                        aria-label={title}
                    />
                    <div className="flex flex-col gap-1.5 mt-1">
                        <span className="text-sm font-medium">{t('guidanceSourceTitle')}</span>
                        <span className="text-xs text-muted-foreground">{t('guidanceSourceDescription')}</span>
                        <SourceFields source={source} onChange={setSource} disabled={isPending} />
                        {!isSourceDirty && <SourceStatusView status={sourceStatus} />}
                    </div>
                    <div className="flex flex-row items-center justify-between gap-4">
                        <span className={cn("text-xs text-muted-foreground", isTooLong && "text-destructive")}>
                            {t('guidanceLength', { length: content.length, max: GUIDANCE_MAX_LENGTH })}
                            {updatedAt && !isDirty && ` · ${t('guidanceUpdatedAt', { date: new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(updatedAt)) })}`}
                        </span>
                        <div className="flex flex-row gap-2">
                            {isDirty && (
                                <Button
                                    variant="outline"
                                    size="sm"
                                    disabled={isPending}
                                    onClick={() => {
                                        setContent(initial);
                                        setSource(initialFields);
                                    }}
                                >
                                    {t('cancel')}
                                </Button>
                            )}
                            <Button size="sm" disabled={!isDirty || isTooLong || isPending} onClick={onSave}>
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
    const statusOf = (level: SourceStatus['level']) => data.sources.find((status) => status.level === level);
    return (
        <div className="flex flex-col gap-8">
            <p className="text-sm text-muted-foreground">{t('guidanceIntro')}</p>
            {(data.global || data.globalSource) && (
                <div className="flex flex-col gap-2">
                    <div className="flex flex-col gap-1">
                        <h4 className="font-medium text-sm">{t('guidanceGlobalTitle')}</h4>
                        <p className="text-sm text-muted-foreground">{t('guidanceGlobalDescription')}</p>
                    </div>
                    {data.global && (
                        <pre className="text-sm whitespace-pre-wrap rounded-md border bg-muted/40 p-3 font-sans">{data.global}</pre>
                    )}
                    {data.globalSource && (
                        <div className="flex flex-col gap-1">
                            <span className="text-sm">{t('guidanceSourceReadOnly', { source: formatSource(data.globalSource) })}</span>
                            <SourceStatusView status={statusOf('global')} />
                        </div>
                    )}
                </div>
            )}
            <GuidanceEditor
                // Re-mount after saving so the editor starts from the saved values.
                key={`workspace-${data.workspace?.updatedAt ?? 'none'}`}
                scope="workspace"
                title={t('guidanceWorkspaceTitle')}
                description={t(data.canEditWorkspace ? 'guidanceWorkspaceDescription' : 'guidanceWorkspaceReadOnlyDescription')}
                initial={data.workspace?.content ?? ''}
                initialSource={data.workspace?.source}
                sourceStatus={statusOf('workspace')}
                updatedAt={data.workspace?.updatedAt}
                readOnly={!data.canEditWorkspace}
            />
            <GuidanceEditor
                key={`user-${data.user?.updatedAt ?? 'none'}`}
                scope="user"
                title={t('guidanceUserTitle')}
                description={t('guidanceUserDescription')}
                initial={data.user?.content ?? ''}
                initialSource={data.user?.source}
                sourceStatus={statusOf('user')}
                updatedAt={data.user?.updatedAt}
            />
        </div>
    );
};
