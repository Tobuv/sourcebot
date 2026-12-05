'use client';

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Loader2Icon, MessageSquareIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { useState } from "react";
import { exportUrl, SweepRunView, useCoverageDetails, useDerivedRows, useRecords, useSweep } from "../sweepClient";
import { CoverageDetailsView, CoverageSummary, IssuesList, PlanSummary, RecordsList, RowsTable, RunProgress, SweepActions, SweepStatusBadge } from "./sweepViews";

const PAGE_SIZE = 50;

const Pager = ({ page, total, pageSize, onChange }: { page: number; total: number; pageSize: number; onChange: (page: number) => void }) => {
    const t = useTranslations('sweep.report');
    const pages = Math.max(1, Math.ceil(total / pageSize));
    return (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>{t('total', { count: total })}</span>
            <span className="flex-1" />
            <Button size="sm" variant="outline" className="h-7" disabled={page <= 1} onClick={() => onChange(page - 1)}>{t('prev')}</Button>
            <span>{t('page', { page, pages })}</span>
            <Button size="sm" variant="outline" className="h-7" disabled={page >= pages} onClick={() => onChange(page + 1)}>{t('next')}</Button>
        </div>
    );
};

const DerivedTables = ({ run }: { run: SweepRunView }) => {
    const t = useTranslations('sweep.report');
    const tables = run.stats?.derived ?? [];
    const [name, setName] = useState(tables.find((d) => d.name === 'comparison')?.name ?? tables[0]?.name);
    const [page, setPage] = useState(1);
    const step = tables.find((d) => d.name === name);
    const { data, isLoading, error } = useDerivedRows(run.id, step && !step.error ? name : undefined, page, PAGE_SIZE);

    if (tables.length === 0) {
        return <div className="text-sm text-muted-foreground">{t('noTables')}</div>;
    }
    return (
        <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
                {tables.map((d) => (
                    <Button key={d.name} size="sm" variant={d.name === name ? 'default' : 'outline'} className="h-7" onClick={() => { setName(d.name); setPage(1); }}>
                        {d.name} <span className="text-xs opacity-70">{d.error ? '!' : d.rows}</span>
                    </Button>
                ))}
                <span className="flex-1" />
                {name && (
                    <Button size="sm" variant="outline" className="h-7" asChild>
                        <a href={exportUrl(run.id, 'csv', name)} download>{t('exportCsv')}</a>
                    </Button>
                )}
            </div>
            {step?.error && <div className="text-sm text-destructive">{step.error}</div>}
            {isLoading && <Loader2Icon className="w-4 h-4 animate-spin" />}
            {error && <div className="text-sm text-destructive">{error.message}</div>}
            {data && (
                <>
                    <RowsTable columns={data.columns} rows={data.rows} />
                    <Pager page={page} total={data.total} pageSize={PAGE_SIZE} onChange={setPage} />
                </>
            )}
        </div>
    );
};

const RecordsBrowser = ({ run, stages }: { run: SweepRunView; stages: string[] }) => {
    const t = useTranslations('sweep.report');
    const [stage, setStage] = useState(stages[0]);
    const [repo, setRepo] = useState('');
    const [path, setPath] = useState('');
    const [page, setPage] = useState(1);
    const { data, isLoading, error } = useRecords(run.id, stage, { repo: repo || undefined, path: path || undefined }, page, 20);
    return (
        <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
                {stages.map((s) => (
                    <Button key={s} size="sm" variant={s === stage ? 'default' : 'outline'} className="h-7" onClick={() => { setStage(s); setPage(1); }}>
                        {s} <span className="text-xs opacity-70">{run.stats?.recordsByStage[s] ?? 0}</span>
                    </Button>
                ))}
                <Input className="h-7 w-48 text-xs" placeholder={t('filterRepo')} value={repo} onChange={(e) => { setRepo(e.target.value); setPage(1); }} />
                <Input className="h-7 w-48 text-xs" placeholder={t('filterPath')} value={path} onChange={(e) => { setPath(e.target.value); setPage(1); }} />
            </div>
            {isLoading && <Loader2Icon className="w-4 h-4 animate-spin" />}
            {error && <div className="text-sm text-destructive">{error.message}</div>}
            {data && (
                <>
                    <RecordsList records={data.records} />
                    <Pager page={page} total={data.total} pageSize={20} onChange={setPage} />
                </>
            )}
        </div>
    );
};

const CoverageTab = ({ run }: { run: SweepRunView }) => {
    const { data, isLoading, error } = useCoverageDetails(run.id);
    return (
        <div className="flex flex-col gap-4">
            {run.stats && <CoverageSummary stats={run.stats} />}
            <IssuesList run={run} />
            {isLoading && <Loader2Icon className="w-4 h-4 animate-spin" />}
            {error && <div className="text-sm text-destructive">{error.message}</div>}
            {data && <CoverageDetailsView details={data} />}
            <RowsTable
                columns={[
                    { name: 'repo', type: 'text' }, { name: 'status', type: 'text' }, { name: 'gap', type: 'text' },
                    { name: 'inScope', type: 'numeric' }, { name: 'processed', type: 'numeric' }, { name: 'skipped', type: 'numeric' },
                    { name: 'errors', type: 'numeric' }, { name: 'mismatch', type: 'numeric' }, { name: 'records', type: 'numeric' },
                    { name: 'unexplained', type: 'numeric' }, { name: 'commit', type: 'text' },
                ]}
                rows={run.repos.map((r) => ({
                    repo: r.repoName ?? '—', status: r.status, gap: r.gapReason, inScope: r.filesInScope, processed: r.processed,
                    skipped: r.skipped, errors: r.errors, mismatch: r.countMismatch, records: r.records,
                    unexplained: r.unexplainedCandidates, commit: r.commit?.slice(0, 12),
                }))}
            />
        </div>
    );
};

export const SweepReport = ({ sweepId }: { sweepId: string }) => {
    const t = useTranslations('sweep.report');
    const { data: view, isLoading, error } = useSweep(sweepId);
    const [selectedRunId, setSelectedRunId] = useState<string | undefined>(undefined);

    if (isLoading) {
        return <div className="p-6"><Loader2Icon className="w-5 h-5 animate-spin" /></div>;
    }
    if (error || !view) {
        return <div className="p-6 text-destructive">{error?.message}</div>;
    }

    const run = view.runs.find((r) => r.id === (selectedRunId ?? view.sweep.acceptedRunId)) ?? view.runs[0];
    const plan = run ? view.versions.find((v) => v.version === run.planVersion) : view.versions[0];
    const finished = run && (run.status === 'SUCCEEDED' || run.status === 'PARTIAL');

    return (
        <div className="w-full max-w-6xl mx-auto p-6 flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-3">
                <h1 className="text-xl font-semibold">{view.sweep.title}</h1>
                <SweepStatusBadge status={view.sweep.status} />
                <span className="flex-1" />
                {view.sweep.chatId && (
                    <Link href={`/chat/${view.sweep.chatId}`} className="text-sm text-muted-foreground hover:underline flex items-center gap-1">
                        <MessageSquareIcon className="w-4 h-4" />{t('openChat')}
                    </Link>
                )}
            </div>
            {plan && <div className="text-sm text-muted-foreground">{plan.plan.question}</div>}

            {view.runs.length > 1 && (
                <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-muted-foreground">{t('runs')}</span>
                    {view.runs.map((r) => (
                        <Button key={r.id} size="sm" variant={r.id === run?.id ? 'default' : 'outline'} className="h-7 text-xs" onClick={() => setSelectedRunId(r.id)}>
                            {t('runLabel', { version: r.planVersion, date: new Date(r.createdAt).toLocaleString() })}
                            {r.id === view.sweep.acceptedRunId && ` ✓`}
                        </Button>
                    ))}
                </div>
            )}

            {run && run.id === view.runs[0]?.id && <SweepActions view={view} />}
            {run && (run.status === 'QUEUED' || run.status === 'RUNNING') && <RunProgress run={run} />}
            {run?.error && <div className="text-sm text-destructive">{run.error}</div>}

            <Tabs defaultValue={finished ? 'results' : 'plan'}>
                <TabsList>
                    <TabsTrigger value="results" disabled={!finished}>{t('tabs.results')}</TabsTrigger>
                    <TabsTrigger value="coverage" disabled={!run?.stats}>{t('tabs.coverage')}</TabsTrigger>
                    <TabsTrigger value="records" disabled={!finished}>{t('tabs.records')}</TabsTrigger>
                    <TabsTrigger value="plan">{t('tabs.plan')}</TabsTrigger>
                </TabsList>
                <TabsContent value="results">{finished && <DerivedTables key={run.id} run={run} />}</TabsContent>
                <TabsContent value="coverage">{run?.stats && <CoverageTab key={run.id} run={run} />}</TabsContent>
                <TabsContent value="records">{finished && plan && <RecordsBrowser key={run.id} run={run} stages={plan.plan.stages.map((s) => s.name)} />}</TabsContent>
                <TabsContent value="plan">{plan && <PlanSummary plan={plan.plan} version={plan.version} planHash={plan.planHash} />}</TabsContent>
            </Tabs>
        </div>
    );
};
