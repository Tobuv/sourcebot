'use client';

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { CheckIcon, ChevronDown, ListChecksIcon, Loader2, PauseCircleIcon, PencilIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/hooks/use-toast";
import { cn, getShortenedNumberDisplayString, isServiceError } from "@/lib/utils";
import { formatCost } from "../cost";
import { decideDeepSearchApproval } from "../client";
import type { FanoutBatchSummary, FanoutDecisionAction, FanoutFieldValue, FanoutItemView } from "../fanout/types";

/**
 * The batches of sub-tasks (deep mode) of the question being researched: their
 * progress, and the approval card of a batch whose pilot is done.
 */
export const FanoutPanel = ({
    batches,
    conversationId,
    canDecide,
}: {
    batches: FanoutBatchSummary[];
    conversationId: string;
    /** Whether the viewer owns the conversation and can approve its batches. */
    canDecide: boolean;
}) => (
    <div className="flex flex-col gap-3 mb-4">
        {batches.map((batch) => batch.state === 'AWAITING_APPROVAL'
            ? <ApprovalCard key={batch.id} batch={batch} conversationId={conversationId} canDecide={canDecide} />
            : <BatchProgress key={batch.id} batch={batch} />)}
    </div>
);

const ProgressBar = ({ value, max }: { value: number, max: number }) => (
    <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden" role="progressbar" aria-valuemin={0} aria-valuemax={max} aria-valuenow={value}>
        <div className="h-full bg-primary transition-[width] duration-500" style={{ width: `${max > 0 ? Math.min(100, (value / max) * 100) : 0}%` }} />
    </div>
);

const BatchProgress = ({ batch }: { batch: FanoutBatchSummary }) => {
    const t = useTranslations('deepSearch');
    const isPilot = batch.state === 'PILOT';
    const tokens = batch.inputTokens + batch.outputTokens;
    return (
        <div className="flex flex-col gap-2 rounded-md border p-3 text-sm">
            <div className="flex items-center gap-2 min-w-0">
                <ListChecksIcon className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
                <span className="truncate" title={batch.description}>{batch.description}</span>
            </div>
            <ProgressBar value={batch.finishedItems} max={isPilot ? batch.pilotItems : batch.totalItems} />
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <span>
                    {isPilot
                        ? t('fanoutPilotProgress', { done: batch.finishedItems, pilot: batch.pilotItems, total: batch.totalItems })
                        : t('fanoutProgress', { done: batch.finishedItems, total: batch.totalItems })}
                </span>
                {batch.failedItems > 0 && (
                    <span className="text-amber-600 dark:text-amber-400">{t('fanoutFailedCount', { count: batch.failedItems })}</span>
                )}
                {tokens > 0 && <span>{t('fanoutTokensUsed', { tokens: getShortenedNumberDisplayString(tokens) })}</span>}
            </div>
        </div>
    );
};

const ApprovalCard = ({
    batch,
    conversationId,
    canDecide,
}: {
    batch: FanoutBatchSummary;
    conversationId: string;
    canDecide: boolean;
}) => {
    const t = useTranslations('deepSearch');
    const locale = useLocale();
    const { toast } = useToast();
    const [isAdjusting, setIsAdjusting] = useState(false);
    const [comment, setComment] = useState('');
    const [pending, setPending] = useState<FanoutDecisionAction>();
    const [decided, setDecided] = useState(false);
    const [showTask, setShowTask] = useState(false);

    const estimate = batch.pilot?.estimate;
    const items = batch.pilot?.items ?? [];
    const remaining = estimate?.remainingItems ?? batch.totalItems - batch.finishedItems;

    const decide = async (decision: FanoutDecisionAction) => {
        setPending(decision);
        const result = await decideDeepSearchApproval(conversationId, {
            decision,
            ...(decision === 'adjust' ? { comment: comment.trim() } : {}),
        });
        setPending(undefined);
        if (isServiceError(result)) {
            toast({ description: t('fanoutDecisionFailed', { reason: result.message }), variant: 'destructive' });
            return;
        }
        // The snapshot stream reports the batch's new state.
        setDecided(true);
    };

    const isBusy = pending !== undefined || decided;

    return (
        <div className="flex flex-col gap-3 rounded-md border border-primary/40 p-4 text-sm">
            <div className="flex items-start gap-2">
                <PauseCircleIcon className="h-4 w-4 mt-0.5 flex-shrink-0 text-primary" />
                <div className="flex flex-col gap-1 min-w-0">
                    <span className="font-medium break-words">{t('fanoutApprovalTitle', { description: batch.description })}</span>
                    <span className="text-muted-foreground">
                        {items.length > 0
                            ? t('fanoutApprovalBody', { pilot: items.length, total: batch.totalItems, remaining })
                            : t('fanoutApprovalBodyNoPilot', { total: batch.totalItems, previous: batch.pilot?.previousItems ?? 0 })}
                    </span>
                </div>
            </div>

            <button
                type="button"
                onClick={() => setShowTask((value) => !value)}
                className="flex items-center gap-1 self-start text-xs text-muted-foreground hover:text-foreground"
                aria-expanded={showTask}
            >
                <ChevronDown className={cn("h-3 w-3 transition-transform -rotate-90", showTask && "rotate-0")} />
                {t('fanoutTask')}
            </button>
            {showTask && (
                <div className="flex flex-col gap-2 rounded-md bg-muted/40 p-3 text-xs">
                    <p className="whitespace-pre-wrap break-words">{batch.task}</p>
                    <ul className="list-disc pl-4 space-y-0.5 text-muted-foreground">
                        {batch.outputFields.map((field) => (
                            <li key={field.name} className="break-words"><span className="font-mono text-foreground">{field.name}</span>: {field.description}</li>
                        ))}
                    </ul>
                </div>
            )}

            {items.length > 0 && <PilotResults batch={batch} items={items} />}

            {estimate && (
                <div className="text-xs text-muted-foreground">
                    {items.length > 0
                        ? t('fanoutEstimate', { remaining: estimate.remainingItems })
                        : t('fanoutEstimateNoPilot', { total: estimate.remainingItems })}{' '}
                    {[
                        // Without items that ran, only the quota can be estimated.
                        estimate.tokensPerItem > 0 ? t('fanoutEstimateTokens', { tokens: getShortenedNumberDisplayString(estimate.tokens) }) : undefined,
                        estimate.cost.length > 0 && estimate.tokensPerItem > 0 ? t('fanoutEstimateCost', { cost: formatCost(estimate.cost, locale) }) : undefined,
                        estimate.tokensPerItem > 0 ? t('fanoutEstimateDuration', { minutes: Math.max(1, Math.round(estimate.durationMs / 60_000)) }) : undefined,
                        estimate.quota > 0 ? t('fanoutEstimateQuota', { quota: estimate.quota }) : undefined,
                    ].filter(Boolean).join(' · ')}
                </div>
            )}

            {!canDecide ? (
                <span className="text-xs text-muted-foreground">{t('fanoutWaitingForOwner')}</span>
            ) : isAdjusting ? (
                <div className="flex flex-col gap-2">
                    <Textarea
                        value={comment}
                        onChange={(event) => setComment(event.target.value)}
                        placeholder={t('fanoutAdjustPlaceholder')}
                        aria-label={t('fanoutAdjust')}
                        maxLength={4000}
                        className="min-h-20 text-sm"
                        autoFocus
                    />
                    <div className="flex flex-wrap gap-2">
                        <Button size="sm" onClick={() => decide('adjust')} disabled={isBusy || comment.trim().length === 0}>
                            {pending === 'adjust' && <Loader2 className="h-3 w-3 mr-1 animate-spin" />}
                            {t('fanoutSubmitAdjust')}
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setIsAdjusting(false)} disabled={isBusy}>
                            {t('fanoutBack')}
                        </Button>
                    </div>
                </div>
            ) : (
                <div className="flex flex-col gap-2">
                    <div className="flex flex-wrap gap-2">
                        <Button size="sm" onClick={() => decide('continue')} disabled={isBusy}>
                            {pending === 'continue' || decided ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <CheckIcon className="h-3 w-3 mr-1" />}
                            {t('fanoutContinue', { remaining })}
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => setIsAdjusting(true)} disabled={isBusy}>
                            <PencilIcon className="h-3 w-3 mr-1" />
                            {t('fanoutAdjust')}
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => decide('skip')} disabled={isBusy}>
                            {pending === 'skip' ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <XIcon className="h-3 w-3 mr-1" />}
                            {t('fanoutSkip')}
                        </Button>
                    </div>
                    <span className="text-xs text-muted-foreground">{t(items.length > 0 ? 'fanoutExpiresHint' : 'fanoutExpiresHintNoPilot')}</span>
                </div>
            )}
        </div>
    );
};

const formatLines = ({ startLine, endLine }: { startLine?: number, endLine?: number }) =>
    startLine === undefined ? '' : `:${startLine}${endLine !== undefined && endLine !== startLine ? `-${endLine}` : ''}`;

/** The file name and lines of an evidence location (the full path is shown on hover). */
const formatShortLocation = (location: { path: string, startLine?: number, endLine?: number }) =>
    `${location.path.split('/').pop() ?? location.path}${formatLines(location)}`;

const PilotResults = ({ batch, items }: { batch: FanoutBatchSummary, items: FanoutItemView[] }) => {
    const t = useTranslations('deepSearch');
    const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
    // Items of one repository (e.g. files) don't need a repository column.
    const repos = new Set(items.map((item) => item.repo).filter((repo) => repo !== undefined));
    const showRepo = repos.size > 1 && items.some((item) => item.repo !== item.key);

    const toggle = (index: number) => setExpanded((current) => {
        const next = new Set(current);
        if (!next.delete(index)) {
            next.add(index);
        }
        return next;
    });

    const formatValue = (value: FanoutFieldValue | undefined) =>
        value === undefined || value === null ? '—'
            : typeof value === 'boolean' ? t(value ? 'fanoutYes' : 'fanoutNo')
                : String(value);

    return (
        <div className="flex flex-col gap-1">
            <span className="text-xs font-medium text-muted-foreground">
                {t('fanoutPilotResults')}
                {repos.size === 1 && <span className="font-normal"> · {[...repos][0]}</span>}
            </span>
            <div className="overflow-x-auto rounded-md border">
                <table className="w-full text-xs">
                    <thead className="bg-muted/40 text-muted-foreground">
                        <tr>
                            <th className="px-2 py-1.5 text-left font-medium">{t('fanoutColumnItem')}</th>
                            {showRepo && <th className="px-2 py-1.5 text-left font-medium">{t('fanoutColumnRepo')}</th>}
                            <th className="px-2 py-1.5 text-left font-medium">{t('fanoutColumnOutcome')}</th>
                            {batch.outputFields.map((field) => (
                                <th key={field.name} className="px-2 py-1.5 text-left font-medium font-mono" title={field.description}>{field.name}</th>
                            ))}
                            <th className="px-2 py-1.5 text-left font-medium">{t('fanoutColumnEvidence')}</th>
                        </tr>
                    </thead>
                    <tbody>
                        {items.map((item) => {
                            const clamp = !expanded.has(item.index) && "line-clamp-4";
                            return (
                            <tr
                                key={item.index}
                                className="border-t align-top cursor-pointer hover:bg-muted/30"
                                onClick={() => toggle(item.index)}
                                aria-expanded={expanded.has(item.index)}
                                title={expanded.has(item.index) ? undefined : t('fanoutExpandRow')}
                            >
                                <td className="px-2 py-1.5 break-all min-w-24">{item.key}</td>
                                {showRepo && <td className="px-2 py-1.5 break-all min-w-24">{item.repo ?? '—'}</td>}
                                {item.report ? (
                                    <>
                                        <td className="px-2 py-1.5 whitespace-nowrap">{t(`fanoutOutcome.${item.report.outcome}`)}</td>
                                        {batch.outputFields.map((field) => (
                                            <td key={field.name} className="px-2 py-1.5 break-words min-w-24 max-w-80">
                                                <div className={cn(clamp)}>{formatValue(item.report?.fields[field.name])}</div>
                                            </td>
                                        ))}
                                        <td className="px-2 py-1.5">
                                            <ul className="space-y-0.5">
                                                {item.report.evidence.slice(0, expanded.has(item.index) ? undefined : 3).map((evidence, index) => (
                                                    <li
                                                        key={index}
                                                        className={cn("font-mono whitespace-nowrap", !evidence.verified && "text-amber-600 dark:text-amber-400")}
                                                        title={`${evidence.path}${formatLines(evidence)}${evidence.verified ? (evidence.note ? `\n${evidence.note}` : '') : `\n${t('fanoutUnverified')}`}`}
                                                    >
                                                        {formatShortLocation(evidence)}
                                                    </li>
                                                ))}
                                                {!expanded.has(item.index) && item.report.evidence.length > 3 && (
                                                    <li className="text-muted-foreground">{t('fanoutMoreEvidence', { count: item.report.evidence.length - 3 })}</li>
                                                )}
                                            </ul>
                                        </td>
                                    </>
                                ) : (
                                    <td colSpan={batch.outputFields.length + 2} className="px-2 py-1.5 text-destructive break-words">
                                        <div className={cn(clamp)}>
                                            {item.state === 'FAILED'
                                                ? t('fanoutItemFailed', { error: item.error ?? '' })
                                                : t('fanoutItemNotRun')}
                                        </div>
                                    </td>
                                )}
                            </tr>
                            );
                        })}
                    </tbody>
                </table>
            </div>
        </div>
    );
};
