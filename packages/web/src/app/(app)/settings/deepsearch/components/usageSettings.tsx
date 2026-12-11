'use client';

import { useEffect, useMemo, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { Loader2 } from "lucide-react";
import { ChartConfig, ChartContainer, ChartTooltip, ChartTooltipContent } from "@/components/ui/chart";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { UserAvatar } from "@/components/userAvatar";
import { DeepSearchUsageReport, getDeepSearchUsage } from "@/features/deepSearch/admin/actions";
import { USAGE_PERIODS, UsagePeriod } from "@/features/deepSearch/admin/usage";
import { getIntlLocale } from "@/i18n/dateLocale";
import { CostAmount, formatCost } from "@/features/deepSearch/cost";
import { isServiceError } from "@/lib/utils";

type ChartMetric = 'questions' | 'tokens';

const StatCard = ({ label, value, hint }: { label: string, value: string, hint?: string }) => (
    <div className="flex flex-col gap-1 rounded-lg border p-4">
        <span className="text-xs text-muted-foreground">{label}</span>
        <span className="text-2xl font-semibold tabular-nums">{value}</span>
        {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </div>
);

const BreakdownTable = ({ title, rows, total, formatNumber, locale }: {
    title: string;
    rows: { key: string, label: React.ReactNode, questions: number, tokens: number, cost: CostAmount[] }[];
    total: number;
    formatNumber: (value: number) => string;
    locale: string;
}) => {
    const t = useTranslations('deepSearchSettings');
    return (
        <div className="flex flex-col gap-2">
            <h4 className="font-medium text-sm">{title}</h4>
            <div className="rounded-lg border">
                <Table>
                    <TableHeader>
                        <TableRow>
                            <TableHead>{title}</TableHead>
                            <TableHead className="text-right">{t('usageQuestions')}</TableHead>
                            <TableHead className="text-right">{t('usageShare')}</TableHead>
                            <TableHead className="text-right">{t('usageTokens')}</TableHead>
                            <TableHead className="text-right">{t('usageCost')}</TableHead>
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {rows.map((row) => (
                            <TableRow key={row.key}>
                                <TableCell className="max-w-[260px] truncate">{row.label}</TableCell>
                                <TableCell className="text-right tabular-nums">{row.questions}</TableCell>
                                <TableCell className="text-right tabular-nums">{total > 0 ? `${Math.round((row.questions / total) * 100)}%` : '—'}</TableCell>
                                <TableCell className="text-right tabular-nums">{formatNumber(row.tokens)}</TableCell>
                                <TableCell className="text-right tabular-nums">{row.cost.length > 0 ? formatCost(row.cost, locale) : '—'}</TableCell>
                            </TableRow>
                        ))}
                        {rows.length === 0 && (
                            <TableRow>
                                <TableCell colSpan={5} className="text-center text-sm text-muted-foreground py-6">{t('usageEmpty')}</TableCell>
                            </TableRow>
                        )}
                    </TableBody>
                </Table>
            </div>
        </div>
    );
};

export const UsageSettings = () => {
    const t = useTranslations('deepSearchSettings');
    const locale = getIntlLocale(useLocale());
    const [days, setDays] = useState<UsagePeriod>(30);
    const [metric, setMetric] = useState<ChartMetric>('questions');
    const [report, setReport] = useState<DeepSearchUsageReport | undefined>(undefined);
    const [error, setError] = useState<string | undefined>(undefined);
    const [isLoading, setIsLoading] = useState(true);

    useEffect(() => {
        let isCurrent = true;
        setIsLoading(true);
        const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        getDeepSearchUsage({ days, timeZone })
            .then((result) => {
                if (!isCurrent) {
                    return;
                }
                if (isServiceError(result)) {
                    setError(result.message);
                } else {
                    setError(undefined);
                    setReport(result);
                }
            })
            .catch((error) => isCurrent && setError(error instanceof Error ? error.message : String(error)))
            .finally(() => isCurrent && setIsLoading(false));
        return () => {
            isCurrent = false;
        };
    }, [days]);

    const formatNumber = useMemo(() => {
        const compact = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 });
        return (value: number) => compact.format(value);
    }, [locale]);
    const formatDay = useMemo(() => {
        const format = new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', timeZone: 'UTC' });
        // Dates are YYYY-MM-DD in the viewer's time zone; format them as calendar dates.
        return (date: string) => format.format(new Date(`${date}T00:00:00Z`));
    }, [locale]);
    const formatDuration = (ms: number) => {
        const seconds = Math.round(ms / 1000);
        return seconds < 60 ? t('usageSeconds', { seconds }) : t('usageMinutes', { minutes: Math.floor(seconds / 60), seconds: seconds % 60 });
    };

    const chartConfig = {
        questions: { label: t('usageQuestions'), color: 'var(--chart-1)' },
        tokens: { label: t('usageTokens'), color: 'var(--chart-1)' },
    } satisfies ChartConfig;

    const totals = report?.totals;
    const totalTokens = totals ? totals.inputTokens + totals.outputTokens : 0;

    return (
        <div className="flex flex-col gap-6">
            <div className="flex flex-row items-start justify-between gap-4">
                <div className="flex flex-col gap-1">
                    <h4 className="font-medium text-sm">{t('usageTitle')}</h4>
                    <p className="text-sm text-muted-foreground">{t('usageDescription')}</p>
                </div>
                <div className="flex flex-row items-center gap-2 flex-shrink-0">
                    {isLoading && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
                    <Select value={String(days)} onValueChange={(value) => setDays(Number(value) as UsagePeriod)}>
                        <SelectTrigger className="h-9 w-[140px]" aria-label={t('usagePeriod')}><SelectValue /></SelectTrigger>
                        <SelectContent>
                            {USAGE_PERIODS.map((period) => (
                                <SelectItem key={period} value={String(period)}>{t('usageLastDays', { days: period })}</SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                </div>
            </div>

            {error && (
                <p className="text-sm text-destructive border border-destructive/40 rounded-md p-3">{t('usageLoadFailed', { reason: error })}</p>
            )}

            {report && totals && (
                <>
                    <div className="grid grid-cols-2 lg:grid-cols-3 2xl:grid-cols-5 gap-3">
                        <StatCard
                            label={t('usageQuestions')}
                            value={String(totals.questions)}
                            hint={t('usageStateSummary', { completed: totals.completed, failed: totals.failed, canceled: totals.canceled })}
                        />
                        <StatCard
                            label={t('usageTokens')}
                            value={formatNumber(totalTokens)}
                            hint={t('usageTokenSplit', { input: formatNumber(totals.inputTokens), output: formatNumber(totals.outputTokens) }) +
                                (totals.inputTokens > 0 ? ` · ${t('usageCacheHitRate', { rate: Math.round((totals.cachedInputTokens / totals.inputTokens) * 100) })}` : '')}
                        />
                        <StatCard
                            label={t('usageCost')}
                            value={totals.cost.amounts.length > 0 ? formatCost(totals.cost.amounts, locale) : '—'}
                            hint={totals.cost.unpricedTokens > 0
                                ? t('usageUnpricedTokens', { tokens: formatNumber(totals.cost.unpricedTokens) })
                                : t('usageCostHint')}
                        />
                        <StatCard label={t('usageActiveUsers')} value={String(totals.activeUsers)} />
                        <StatCard
                            label={t('usageAverageDuration')}
                            value={totals.averageDurationMs !== undefined ? formatDuration(totals.averageDurationMs) : '—'}
                            hint={totals.averageSteps !== undefined ? t('usageAverageSteps', { steps: totals.averageSteps }) : undefined}
                        />
                    </div>

                    <div className="flex flex-col gap-2">
                        <div className="flex flex-row items-center justify-between gap-4">
                            <h4 className="font-medium text-sm">{t('usageDaily')}</h4>
                            <Select value={metric} onValueChange={(value) => setMetric(value as ChartMetric)}>
                                <SelectTrigger className="h-8 w-[150px]" aria-label={t('usageChartMetric')}><SelectValue /></SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="questions">{t('usageQuestions')}</SelectItem>
                                    <SelectItem value="tokens">{t('usageTokens')}</SelectItem>
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="rounded-lg border p-4">
                            <ChartContainer config={chartConfig} className="aspect-auto h-[220px] w-full">
                                <BarChart data={report.daily} margin={{ left: 0, right: 8, top: 8 }}>
                                    <CartesianGrid vertical={false} />
                                    <XAxis dataKey="date" tickLine={false} axisLine={false} tickMargin={8} minTickGap={24} tickFormatter={formatDay} />
                                    <YAxis tickLine={false} axisLine={false} width={48} allowDecimals={false} tickFormatter={(value: number) => formatNumber(value)} />
                                    <ChartTooltip
                                        cursor={false}
                                        content={<ChartTooltipContent labelFormatter={(value) => formatDay(String(value))} />}
                                    />
                                    <Bar dataKey={metric} fill={`var(--color-${metric})`} radius={3} />
                                </BarChart>
                            </ChartContainer>
                        </div>
                    </div>

                    <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
                        <BreakdownTable
                            title={t('usageBySource')}
                            total={totals.questions}
                            formatNumber={formatNumber}
                            locale={locale}
                            rows={report.bySource.map((item) => ({
                                ...item,
                                label: ['web', 'api', 'mcp', 'slack'].includes(item.key) ? t(`usageSourceName.${item.key as 'web' | 'api' | 'mcp' | 'slack'}`) : item.key,
                            }))}
                        />
                        <BreakdownTable
                            title={t('usageByModel')}
                            total={totals.questions}
                            formatNumber={formatNumber}
                            locale={locale}
                            rows={report.byModel.map((item) => ({ ...item, label: <span title={item.key}>{item.label}</span> }))}
                        />
                    </div>

                    <BreakdownTable
                        title={t('usageTopUsers')}
                        total={totals.questions}
                        formatNumber={formatNumber}
                        locale={locale}
                        rows={report.byUser.map((item) => ({
                            ...item,
                            label: (
                                <span className="flex flex-row items-center gap-2 min-w-0">
                                    <UserAvatar email={item.email} imageUrl={item.image} className="h-6 w-6 flex-shrink-0" />
                                    <span className="truncate">{item.name ?? item.email ?? t('usageDeletedUser')}</span>
                                </span>
                            ),
                        }))}
                    />
                </>
            )}
        </div>
    );
};
