'use client';

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useToast } from "@/components/hooks/use-toast";
import { cn } from "@/lib/utils";
import { FILE_ERROR_REASONS, REPO_GAP_REASONS, SweepPlan, SweepRunStats, SYSTEM_SKIP_REASONS } from "@sourcebot/shared/client";
import { useQueryClient } from "@tanstack/react-query";
import { CheckIcon, DownloadIcon, Loader2Icon, PlayIcon, RotateCcwIcon, SquareIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { exportUrl, isRunActive, SweepColumn, SweepCoverageDetails, SweepRecordView, SweepRunView, sweepFetch, SweepView } from "../sweepClient";

const STATUS_VARIANT: Record<string, 'default' | 'secondary' | 'destructive' | 'outline'> = {
    DRAFT: 'outline', REVIEW: 'secondary', ACCEPTED: 'default', CANCELLED: 'outline',
    QUEUED: 'outline', RUNNING: 'secondary', SUCCEEDED: 'default', PARTIAL: 'destructive', FAILED: 'destructive',
};

export const SweepStatusBadge = ({ status }: { status: string }) => {
    const t = useTranslations('sweep.status');
    return (
        <Badge variant={STATUS_VARIANT[status] ?? 'outline'} className="gap-1 whitespace-nowrap">
            {(status === 'RUNNING' || status === 'QUEUED') && <Loader2Icon className="w-3 h-3 animate-spin" />}
            {t(status as 'DRAFT')}
        </Badge>
    );
};

const Mono = ({ children }: { children: React.ReactNode }) => (
    <code className="text-xs bg-muted px-1 py-0.5 rounded break-all">{children}</code>
);

const describeExpectedCount = (expected: SweepPlan['stages'][number]['expectedCount']) => {
    if (!expected) {
        return undefined;
    }
    if ('regex' in expected) {
        return `regex ${expected.regex}`;
    }
    if ('xpath' in expected) {
        return `xpath ${expected.xpath}`;
    }
    return `jsonpath ${expected.jsonpath}`;
};

/** A readable summary of a plan version. */
export const PlanSummary = ({ plan, version, planHash }: { plan: SweepPlan; version: number; planHash: string }) => {
    const t = useTranslations('sweep.plan');
    const [showJson, setShowJson] = useState(false);
    return (
        <div className="flex flex-col gap-2 text-sm">
            <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{t('version', { version })}</span>
                <span className="text-xs text-muted-foreground">{t('hash', { hash: planHash.slice(0, 12) })}</span>
            </div>
            <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1">
                <dt className="text-muted-foreground">{t('repos')}</dt>
                <dd>{t('repoCount', { count: plan.scope.repos.length })}{plan.scope.ref ? <> · <Mono>{plan.scope.ref}</Mono></> : null}</dd>
                <dt className="text-muted-foreground">{t('include')}</dt>
                <dd className="flex flex-wrap gap-1">{plan.scope.include.map((g) => <Mono key={g}>{g}</Mono>)}</dd>
                {plan.scope.exclude.length > 0 && <>
                    <dt className="text-muted-foreground">{t('exclude')}</dt>
                    <dd className="flex flex-wrap gap-1">{plan.scope.exclude.map((g) => <Mono key={g}>{g}</Mono>)}</dd>
                </>}
                <dt className="text-muted-foreground">{t('signature')}</dt>
                <dd className="flex flex-wrap gap-1">
                    {plan.scope.contentSignature.length > 0
                        ? plan.scope.contentSignature.map((s) => <Mono key={s}>{s}</Mono>)
                        : <span className="text-amber-600">{t('noSignature')}</span>}
                </dd>
                {plan.scope.knownExclusions.length > 0 && <>
                    <dt className="text-muted-foreground">{t('knownExclusions')}</dt>
                    <dd className="flex flex-col gap-0.5">{plan.scope.knownExclusions.map((e) => <span key={e.glob}><Mono>{e.glob}</Mono> {e.desc}</span>)}</dd>
                </>}
                {plan.allowedSkipReasons.length > 0 && <>
                    <dt className="text-muted-foreground">{t('allowedSkips')}</dt>
                    <dd className="flex flex-col gap-0.5">{plan.allowedSkipReasons.map((r) => <span key={r.code}><Mono>{r.code}</Mono> {r.desc}</span>)}</dd>
                </>}
            </dl>
            <div className="flex flex-col gap-1">
                <span className="text-muted-foreground">{t('stages')}</span>
                {plan.stages.map((stage) => {
                    const expected = describeExpectedCount(stage.expectedCount);
                    return (
                        <div key={stage.name} className="border rounded px-2 py-1">
                            <div className="flex flex-wrap items-center gap-2">
                                <Mono>{stage.name}</Mono>
                                <Badge variant="outline">{stage.extractor.type}</Badge>
                                <Mono>{stage.extractor.type === 'regex' ? stage.extractor.pattern : stage.extractor.select}</Mono>
                            </div>
                            {stage.description && <div className="text-xs text-muted-foreground mt-0.5">{stage.description}</div>}
                            <div className={cn("text-xs mt-0.5", expected ? "text-muted-foreground" : "text-amber-600")}>
                                {expected ? t('countCheck', { expr: expected }) : t('noCountCheck')}
                            </div>
                        </div>
                    );
                })}
            </div>
            {plan.derive.length > 0 && (
                <div className="text-xs text-muted-foreground">{t('derive', { names: plan.derive.map((d) => d.name).join(', ') })}</div>
            )}
            <div className="text-xs">
                <span className="text-muted-foreground">{t('comparison')}</span> {plan.comparison.description}
            </div>
            <button className="text-xs text-left underline text-muted-foreground w-fit" onClick={() => setShowJson((v) => !v)}>
                {showJson ? t('hideJson') : t('showJson')}
            </button>
            {showJson && (
                <pre className="text-xs bg-muted rounded p-2 overflow-auto max-h-80">{JSON.stringify(plan, null, 2)}</pre>
            )}
        </div>
    );
};

const Stat = ({ label, value, warn }: { label: string; value: React.ReactNode; warn?: boolean }) => (
    <div className="flex flex-col border rounded px-2 py-1 min-w-0">
        <span className="text-xs text-muted-foreground truncate">{label}</span>
        <span className={cn("text-base font-medium tabular-nums", warn && "text-destructive")}>{value}</span>
    </div>
);

/** Progress of an active run. */
export const RunProgress = ({ run }: { run: SweepRunView }) => {
    const t = useTranslations('sweep.run');
    const done = run.repos.filter((r) => r.status === 'DONE' || r.status === 'SKIPPED' || r.status === 'ERROR').length;
    const total = run.repos.length;
    const percent = total === 0 ? 0 : Math.round((done / total) * 100);
    return (
        <div className="flex flex-col gap-1 text-sm">
            <div className="flex justify-between text-xs text-muted-foreground">
                <span>{t('progress', { done, total })}</span>
                <span>{t('files', { count: run.repos.reduce((sum, r) => sum + r.processed + r.skipped + r.errors, 0) })}</span>
            </div>
            <div className="h-1.5 bg-muted rounded overflow-hidden">
                <div className="h-full bg-primary transition-all" style={{ width: `${percent}%` }} />
            </div>
        </div>
    );
};

/** The three coverage layers as numbers. */
export const CoverageSummary = ({ stats }: { stats: SweepRunStats }) => {
    const t = useTranslations('sweep.coverage');
    return (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <Stat label={t('repos')} value={stats.reposWithGaps > 0 ? `${stats.repos - stats.reposWithGaps} / ${stats.repos}` : stats.repos} warn={stats.reposWithGaps > 0} />
            <Stat label={t('filesInScope')} value={stats.filesInScope} />
            <Stat label={t('processed')} value={stats.processed} />
            <Stat label={t('records')} value={stats.records} />
            <Stat label={t('skipped')} value={stats.skipped} />
            <Stat label={t('errors')} value={stats.errors} warn={stats.errors > 0} />
            <Stat label={t('countMismatch')} value={stats.countMismatch} warn={stats.countMismatch > 0} />
            <Stat label={t('unexplained')} value={`${stats.unexplainedCandidates} / ${stats.outOfScopeCandidates}`} warn={stats.unexplainedCandidates > 0} />
        </div>
    );
};

type Issue = { key: string; level: 'error' | 'warning' | 'info'; text: string };

/** Everything that keeps the run from being a complete answer. */
export const collectIssues = (run: SweepRunView, t: ReturnType<typeof useTranslations<'sweep.issues'>>): Issue[] => {
    const stats = run.stats;
    const issues: Issue[] = [];
    if (run.error) {
        issues.push({ key: 'run', level: 'error', text: t('runError', { error: run.error }) });
    }
    for (const repo of run.repos.filter((r) => r.gapReason || r.status === 'ERROR')) {
        const reason = repo.gapReason ? (REPO_GAP_REASONS as Record<string, string>)[repo.gapReason] ?? repo.gapReason : repo.error ?? '';
        issues.push({ key: `repo-${repo.repoId}`, level: 'error', text: t('repoGap', { repo: repo.repoName ?? t('hiddenRepo'), reason }) });
    }
    if (!stats) {
        return issues;
    }
    for (const [reason, count] of Object.entries(stats.errorsByReason)) {
        issues.push({ key: `err-${reason}`, level: 'error', text: t('fileErrors', { count, reason: (FILE_ERROR_REASONS as Record<string, string>)[reason] ?? reason }) });
    }
    if (stats.unexplainedCandidates > 0) {
        issues.push({ key: 'unexplained', level: 'error', text: t('unexplained', { count: stats.unexplainedCandidates }) });
    }
    for (const d of stats.derived.filter((d) => d.error)) {
        issues.push({ key: `derive-${d.name}`, level: 'error', text: t('deriveError', { name: d.name, error: d.error! }) });
    }
    if (stats.inScopeWithoutSignature > 0) {
        issues.push({ key: 'nosig', level: 'warning', text: t('withoutSignature', { count: stats.inScopeWithoutSignature }) });
    }
    if (stats.zeroRecords > 0) {
        issues.push({ key: 'zero', level: 'warning', text: t('zeroRecords', { count: stats.zeroRecords }) });
    }
    if (stats.stagesWithoutCountCheck.length > 0) {
        issues.push({ key: 'nocount', level: 'warning', text: t('noCountCheck', { stages: stats.stagesWithoutCountCheck.join(', ') }) });
    }
    for (const [reason, count] of Object.entries(stats.skippedByReason)) {
        issues.push({ key: `skip-${reason}`, level: 'info', text: t('skipped', { count, reason: (SYSTEM_SKIP_REASONS as Record<string, string>)[reason] ?? reason }) });
    }
    return issues;
};

export const IssuesList = ({ run }: { run: SweepRunView }) => {
    const t = useTranslations('sweep.issues');
    const issues = collectIssues(run, t);
    if (issues.length === 0) {
        return <div className="text-sm text-green-600 flex items-center gap-1"><CheckIcon className="w-4 h-4" />{t('none')}</div>;
    }
    return (
        <ul className="flex flex-col gap-1 text-sm">
            {issues.map((issue) => (
                <li key={issue.key} className="flex gap-2">
                    <span className={cn("mt-1.5 w-1.5 h-1.5 rounded-full flex-shrink-0",
                        issue.level === 'error' ? 'bg-destructive' : issue.level === 'warning' ? 'bg-amber-500' : 'bg-muted-foreground')} />
                    <span>{issue.text}</span>
                </li>
            ))}
        </ul>
    );
};

const formatCell = (value: unknown) => {
    if (value === null || value === undefined) {
        return '';
    }
    if (typeof value === 'object') {
        return JSON.stringify(value);
    }
    return String(value);
};

/** A plain table of query rows. */
export const RowsTable = ({ columns, rows, className }: { columns: SweepColumn[]; rows: Record<string, unknown>[]; className?: string }) => (
    <div className={cn("border rounded overflow-auto", className)}>
        <Table>
            <TableHeader>
                <TableRow>
                    {columns.map((c) => <TableHead key={c.name} className="whitespace-nowrap">{c.name}</TableHead>)}
                </TableRow>
            </TableHeader>
            <TableBody>
                {rows.map((row, i) => (
                    <TableRow key={i}>
                        {columns.map((c) => (
                            <TableCell key={c.name} className={cn("align-top text-xs max-w-[28rem]", c.type === 'numeric' && "text-right tabular-nums", c.type === 'jsonb' && "font-mono break-all")}>
                                {formatCell(row[c.name])}
                            </TableCell>
                        ))}
                    </TableRow>
                ))}
            </TableBody>
        </Table>
    </div>
);

/** Records with their source text next to the extracted data. */
export const RecordsList = ({ records }: { records: SweepRecordView[] }) => {
    const t = useTranslations('sweep.records');
    if (records.length === 0) {
        return <div className="text-sm text-muted-foreground">{t('empty')}</div>;
    }
    return (
        <div className="flex flex-col gap-2">
            {records.map((record) => (
                <div key={record.id} className="border rounded text-xs">
                    <div className="px-2 py-1 border-b bg-muted/50 font-mono truncate" title={`${record.repo} ${record.path}`}>
                        {record.repo} · {record.path}:{record.lineStart}{record.lineEnd !== record.lineStart ? `-${record.lineEnd}` : ''}
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x">
                        <pre className="p-2 overflow-auto max-h-60 whitespace-pre-wrap break-all">{record.raw ?? t('noRaw')}</pre>
                        <pre className="p-2 overflow-auto max-h-60 whitespace-pre-wrap break-all">{JSON.stringify(record.data, null, 2)}</pre>
                    </div>
                </div>
            ))}
        </div>
    );
};

/** Files with errors or skips, files without records and matching files outside the scope. */
export const CoverageDetailsView = ({ details }: { details: SweepCoverageDetails }) => {
    const t = useTranslations('sweep.coverageDetails');
    return (
        <div className="flex flex-col gap-4 text-sm">
            <section className="flex flex-col gap-1">
                <h4 className="font-medium">{t('files', { count: details.files.length })}</h4>
                {details.files.length > 0 && (
                    <RowsTable
                        className="max-h-96"
                        columns={[{ name: 'repo', type: 'text' }, { name: 'path', type: 'text' }, { name: 'stage', type: 'text' }, { name: 'status', type: 'text' }, { name: 'reason', type: 'text' }, { name: 'expected', type: 'numeric' }, { name: 'actual', type: 'numeric' }, { name: 'message', type: 'text' }]}
                        rows={details.files.map((f) => ({ ...f, expected: f.expectedCount, actual: f.actualCount }))}
                    />
                )}
            </section>
            <section className="flex flex-col gap-1">
                <h4 className="font-medium">{t('candidates', { count: details.candidates.length })}</h4>
                {details.candidates.length > 0 && (
                    <RowsTable
                        className="max-h-96"
                        columns={[{ name: 'repo', type: 'text' }, { name: 'path', type: 'text' }, { name: 'explainedBy', type: 'text' }]}
                        rows={details.candidates}
                    />
                )}
            </section>
            <section className="flex flex-col gap-1">
                <h4 className="font-medium">{t('zeroRecords', { count: details.zeroRecordFiles.length })}</h4>
                {details.zeroRecordFiles.length > 0 && (
                    <RowsTable
                        className="max-h-96"
                        columns={[{ name: 'repo', type: 'text' }, { name: 'path', type: 'text' }, { name: 'stage', type: 'text' }]}
                        rows={details.zeroRecordFiles}
                    />
                )}
            </section>
        </div>
    );
};

/** Buttons acting on the sweep: confirm a plan, cancel, retry, accept and export a run. */
export const SweepActions = ({ view, onAfterAction, extra }: {
    view: SweepView;
    onAfterAction?: () => void;
    extra?: React.ReactNode;
}) => {
    const t = useTranslations('sweep.actions');
    const { toast } = useToast();
    const queryClient = useQueryClient();
    const [pending, setPending] = useState<string | null>(null);
    const latest = view.versions[0];
    const run = view.runs[0];
    const isOwner = view.access === 'owner';
    const runActive = isRunActive(run);
    const finished = run && (run.status === 'SUCCEEDED' || run.status === 'PARTIAL');
    const confirmable = latest && !runActive && (!run || run.planVersion !== latest.version || run.status === 'FAILED' || run.status === 'CANCELLED');

    const act = async (name: string, url: string, body?: unknown) => {
        setPending(name);
        try {
            await sweepFetch(url, { method: 'POST', body: JSON.stringify(body ?? {}) });
            await queryClient.invalidateQueries({ queryKey: ['sweep'] });
            onAfterAction?.();
        } catch (error) {
            toast({ description: t('failed', { reason: error instanceof Error ? error.message : String(error) }), variant: 'destructive' });
        } finally {
            setPending(null);
        }
    };

    const runUrl = (action: string) => `/api/sweeps/runs/${encodeURIComponent(run!.id)}/${action}`;

    return (
        <div className="flex flex-wrap items-center gap-2">
            {isOwner && confirmable && (
                <Button size="sm" disabled={!!pending} onClick={() => act('confirm', `/api/sweeps/${encodeURIComponent(view.sweep.id)}/confirm`, { version: latest.version, planHash: latest.planHash })}>
                    {pending === 'confirm' ? <Loader2Icon className="w-4 h-4 animate-spin" /> : <PlayIcon className="w-4 h-4" />}
                    {t('confirm', { version: latest.version })}
                </Button>
            )}
            {isOwner && runActive && (
                <Button size="sm" variant="outline" disabled={!!pending} onClick={() => act('cancel', runUrl('cancel'))}>
                    <SquareIcon className="w-4 h-4" />{t('cancel')}
                </Button>
            )}
            {isOwner && run && (run.status === 'PARTIAL' || run.status === 'FAILED') && (
                <Button size="sm" variant="outline" disabled={!!pending} onClick={() => act('retry', runUrl('retry'))}>
                    <RotateCcwIcon className="w-4 h-4" />{t('retry')}
                </Button>
            )}
            {isOwner && finished && view.sweep.acceptedRunId !== run.id && (
                <Button size="sm" variant="outline" disabled={!!pending} onClick={() => act('accept', runUrl('accept'))}>
                    <CheckIcon className="w-4 h-4" />{t('accept')}
                </Button>
            )}
            {finished && (
                <Button size="sm" variant="outline" asChild>
                    <a href={exportUrl(run.id, 'xlsx')} download>
                        <DownloadIcon className="w-4 h-4" />{t('export')}
                    </a>
                </Button>
            )}
            {extra}
        </div>
    );
};
