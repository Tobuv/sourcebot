'use client';

import { useTranslations } from "next-intl";
import { AlertTriangleIcon, ListChecksIcon } from "lucide-react";
import { Separator } from "@/components/ui/separator";
import type { ToolResult } from "@/features/tools/types";
import type { FanOutMetadata } from "@/features/deepSearch/fanout/types";
import { cn, getShortenedNumberDisplayString } from "@/lib/utils";
import { ArtifactList } from "../../artifactList";

const hasResult = (metadata: unknown): metadata is FanOutMetadata =>
    !!metadata && typeof metadata === 'object' && typeof (metadata as FanOutMetadata).batchId === 'string';

export const FanOutToolComponent = ({ metadata, output }: ToolResult<FanOutMetadata>) => {
    const t = useTranslations('chatTools');

    if (!hasResult(metadata)) {
        return <span className="text-sm text-muted-foreground">{output}</span>;
    }

    const tokens = metadata.inputTokens + metadata.outputTokens;
    const decision = metadata.state === 'DECLINED' ? metadata.decision : undefined;

    return (
        <div className="flex flex-col gap-2 min-w-0">
            <div className="flex items-center gap-2 select-none cursor-default text-sm text-muted-foreground min-w-0">
                <ListChecksIcon className="h-3.5 w-3.5 flex-shrink-0" />
                <span className="flex-shrink-0">{t('fanOutRan')}</span>
                <span className="text-foreground truncate" title={metadata.description}>{metadata.description}</span>
                <span className={cn("flex-shrink-0 ml-auto text-xs", metadata.failedItems > 0 && "text-amber-600 dark:text-amber-400")}>
                    {t('fanOutStats', { done: metadata.doneItems, total: metadata.totalItems })}
                </span>
                <Separator orientation="vertical" className="h-3 flex-shrink-0" />
            </div>
            <div className="flex flex-col gap-2 pl-5 min-w-0 text-xs text-muted-foreground">
                {metadata.state === 'CANCELED' && <span>{t('fanOutCanceled')}</span>}
                {decision && (
                    <span className="break-words">
                        {decision.action === 'adjust'
                            ? t('fanOutAdjusted', { comment: decision.comment ?? '' })
                            : decision.action === 'expired'
                                ? t('fanOutExpired')
                                : t('fanOutSkipped')}
                    </span>
                )}
                {metadata.doneItems > 0 && (
                    <span>
                        {t('fanOutOutcomes', {
                            answered: metadata.outcomes.answered,
                            notFound: metadata.outcomes.not_found,
                            unclear: metadata.outcomes.unclear,
                        })}
                    </span>
                )}
                {(metadata.failedItems > 0 || metadata.skippedItems > 0) && (
                    <span>
                        {[
                            metadata.failedItems > 0 ? t('fanOutFailedItems', { count: metadata.failedItems }) : undefined,
                            metadata.skippedItems > 0 ? t('fanOutSkippedItems', { count: metadata.skippedItems }) : undefined,
                        ].filter(Boolean).join(' · ')}
                    </span>
                )}
                {metadata.unverifiedEvidence > 0 && (
                    <span className="flex items-start gap-1 text-amber-600 dark:text-amber-400">
                        <AlertTriangleIcon className="h-3 w-3 mt-0.5 flex-shrink-0" />
                        {t('fanOutUnverified', { count: metadata.unverifiedEvidence })}
                    </span>
                )}
                {tokens > 0 && (
                    <span>
                        {[
                            t('fanOutTokens', { tokens: getShortenedNumberDisplayString(tokens) }),
                            metadata.durationMs !== undefined
                                ? t('fanOutDuration', { minutes: Math.max(1, Math.round(metadata.durationMs / 60_000)) })
                                : undefined,
                        ].filter(Boolean).join(' · ')}
                    </span>
                )}
                {metadata.artifacts.length > 0 && (
                    <div className="flex flex-col gap-1">
                        <span className="font-medium">{t('fanOutFiles')}</span>
                        <ArtifactList artifacts={metadata.artifacts} preview={false} />
                    </div>
                )}
            </div>
        </div>
    );
};
