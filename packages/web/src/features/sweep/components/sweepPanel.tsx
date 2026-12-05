'use client';

import { Button } from "@/components/ui/button";
import { ChevronDownIcon, ChevronUpIcon, ExternalLinkIcon, MessageSquareTextIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { useState } from "react";
import { isRunActive, SweepView, useDerivedRows } from "../sweepClient";
import { CoverageSummary, IssuesList, PlanSummary, RowsTable, RunProgress, SweepActions, SweepStatusBadge } from "./sweepViews";

const PREVIEW_ROWS = 10;

const ComparisonPreview = ({ runId, rows }: { runId: string; rows: number }) => {
    const t = useTranslations('sweep.panel');
    const { data, isLoading, error } = useDerivedRows(runId, 'comparison', 1, PREVIEW_ROWS);
    if (isLoading) {
        return <div className="text-xs text-muted-foreground">{t('loading')}</div>;
    }
    if (error) {
        return <div className="text-xs text-destructive">{error.message}</div>;
    }
    if (!data) {
        return null;
    }
    return (
        <div className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">{t('comparisonRows', { count: rows, shown: Math.min(rows, PREVIEW_ROWS) })}</span>
            {data.rows.length > 0 && <RowsTable columns={data.columns} rows={data.rows} className="max-h-64" />}
        </div>
    );
};

/**
 * The chat's sweep, shown above the chat box in sweep mode: the plan to confirm, the progress of
 * the run and the coverage of the result.
 */
export const SweepPanel = ({ view, onAnalyze }: { view: SweepView | null; onAnalyze?: (text: string) => void }) => {
    const t = useTranslations('sweep.panel');
    const [isCollapsed, setIsCollapsed] = useState(false);

    if (!view) {
        return (
            <div className="border rounded-md px-3 py-2 mb-2 text-sm text-muted-foreground">
                {t('empty')}
            </div>
        );
    }

    const latest = view.versions[0];
    const run = view.runs[0];
    const runIsForLatest = run && latest && run.planVersion === latest.version;
    const showPlan = latest && (!runIsForLatest || run.status === 'FAILED' || run.status === 'CANCELLED');
    const finished = run && (run.status === 'SUCCEEDED' || run.status === 'PARTIAL');
    const comparison = run?.stats?.derived.find((d) => d.name === 'comparison');

    return (
        <div className="border rounded-md mb-2 text-sm bg-background">
            <div className="flex items-center gap-2 px-3 py-2">
                <span className="font-medium truncate">{view.sweep.title}</span>
                <SweepStatusBadge status={run && isRunActive(run) ? run.status : view.sweep.status} />
                {view.sweep.acceptedRunId && run?.id === view.sweep.acceptedRunId && <span className="text-xs text-green-600">{t('accepted')}</span>}
                <span className="flex-1" />
                <Link href={`/sweep/${view.sweep.id}`} className="text-xs text-muted-foreground hover:underline flex items-center gap-1">
                    {t('report')}<ExternalLinkIcon className="w-3 h-3" />
                </Link>
                <Button variant="ghost" size="icon" className="h-6 w-6" onClick={() => setIsCollapsed((v) => !v)} aria-label={t('toggle')}>
                    {isCollapsed ? <ChevronUpIcon className="w-4 h-4" /> : <ChevronDownIcon className="w-4 h-4" />}
                </Button>
            </div>
            {!isCollapsed && (
                <div className="flex flex-col gap-3 px-3 pb-3 max-h-[50vh] overflow-auto">
                    {showPlan && (
                        <>
                            <div className="text-xs text-muted-foreground">{t('reviewPlan')}</div>
                            <PlanSummary plan={latest.plan} version={latest.version} planHash={latest.planHash} />
                        </>
                    )}
                    {run && (
                        <div className="flex flex-col gap-2">
                            <div className="text-xs text-muted-foreground">
                                {t('runOf', { version: run.planVersion })} <SweepStatusBadge status={run.status} />
                            </div>
                            {isRunActive(run) && <RunProgress run={run} />}
                            {run.stats && <CoverageSummary stats={run.stats} />}
                            {(finished || run.status === 'FAILED') && <IssuesList run={run} />}
                            {finished && comparison && !comparison.error && <ComparisonPreview runId={run.id} rows={comparison.rows} />}
                        </div>
                    )}
                    <SweepActions
                        view={view}
                        extra={finished && onAnalyze && (
                            <Button size="sm" variant="outline" onClick={() => onAnalyze(view.sweep.acceptedRunId === run.id ? t('analyzePrompt') : t('reviewPrompt'))}>
                                <MessageSquareTextIcon className="w-4 h-4" />
                                {view.sweep.acceptedRunId === run.id ? t('analyze') : t('review')}
                            </Button>
                        )}
                    />
                </div>
            )}
        </div>
    );
};
