'use client';

import { useToast } from "@/components/hooks/use-toast";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { triggerPreciseIndex } from "@/features/workerApi/actions";
import { isServiceError } from "@/lib/utils";
import { Loader2, Zap } from "lucide-react";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { DisplayDate } from "../../components/DisplayDate";

export type PreciseIndexRow = {
    id: string;
    indexer: string;
    commitHash: string;
    status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';
    error: string | null;
    failureCount: number;
    updatedAt: Date;
};

interface PreciseIndexCardProps {
    repoId: number;
    indexes: PreciseIndexRow[];
    isEnabled: boolean;
    canTrigger: boolean;
    /** PRECISE_CODE_NAV_MAX_CONSECUTIVE_FAILURES (0 = unlimited). */
    maxConsecutiveFailures: number;
}

/** Mirrors the worker's retry policy (packages/backend/src/scip/retryPolicy.ts). */
const getFailureCount = (index: PreciseIndexRow) => index.status === 'FAILED' ? Math.max(index.failureCount, 1) : 0;

export const PreciseIndexCard = ({ repoId, indexes, isEnabled, canTrigger, maxConsecutiveFailures }: PreciseIndexCardProps) => {
    const t = useTranslations('preciseIndex');
    const { toast } = useToast();
    const router = useRouter();
    const [isTriggering, setIsTriggering] = useState(false);

    const onTrigger = async () => {
        setIsTriggering(true);
        const response = await triggerPreciseIndex(repoId);
        setIsTriggering(false);

        if (isServiceError(response)) {
            toast({ description: t('triggerFailed', { reason: response.message }) });
            return;
        }
        toast({
            description: response.status === 'running'
                ? t('alreadyRunning')
                : t('triggered', { commit: response.commitHash.slice(0, 8) }),
        });
        router.refresh();
    };

    const statusBadge = (index: PreciseIndexRow) => {
        switch (index.status) {
            case 'COMPLETED':
                return <Badge variant="outline" className="text-green-600 border-green-600/40">{t('statusCompleted')}</Badge>;
            case 'FAILED':
                return <Badge variant="destructive">{t('statusFailed')}</Badge>;
            case 'IN_PROGRESS':
                return <Badge variant="secondary">{t('statusInProgress')}</Badge>;
            default:
                return <Badge variant="secondary">{t('statusPending')}</Badge>;
        }
    };

    return (
        <Card className="mb-8">
            <CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0">
                <div className="space-y-1.5">
                    <CardTitle>{t('title')}</CardTitle>
                    <CardDescription>{isEnabled ? t('description') : t('disabled')}</CardDescription>
                </div>
                {isEnabled && canTrigger && (
                    <Button variant="outline" size="sm" onClick={onTrigger} disabled={isTriggering} className="shrink-0">
                        {isTriggering ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Zap className="h-4 w-4 mr-2" />}
                        {t('generateNow')}
                    </Button>
                )}
            </CardHeader>
            {isEnabled && (
                <CardContent>
                    {indexes.length === 0 ? (
                        <p className="text-sm text-muted-foreground">{t('none')}</p>
                    ) : (
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead>{t('colIndexer')}</TableHead>
                                    <TableHead>{t('colCommit')}</TableHead>
                                    <TableHead>{t('colStatus')}</TableHead>
                                    <TableHead>{t('colFailures')}</TableHead>
                                    <TableHead>{t('colUpdated')}</TableHead>
                                    <TableHead>{t('colError')}</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {indexes.map((index) => {
                                    const failureCount = getFailureCount(index);
                                    const isExhausted = maxConsecutiveFailures > 0 && failureCount >= maxConsecutiveFailures;
                                    return (
                                        <TableRow key={index.id}>
                                            <TableCell className="font-mono text-xs">{index.indexer}</TableCell>
                                            <TableCell className="font-mono text-xs">{index.commitHash.slice(0, 8)}</TableCell>
                                            <TableCell>
                                                <div className="flex flex-wrap items-center gap-1">
                                                    {statusBadge(index)}
                                                    {isExhausted && (
                                                        <Badge variant="outline" title={t('autoRetryStoppedHint')}>{t('autoRetryStopped')}</Badge>
                                                    )}
                                                </div>
                                            </TableCell>
                                            <TableCell className="text-sm">
                                                {failureCount > 0
                                                    ? (maxConsecutiveFailures > 0 ? `${failureCount} / ${maxConsecutiveFailures}` : failureCount)
                                                    : '-'}
                                            </TableCell>
                                            <TableCell className="text-sm"><DisplayDate date={index.updatedAt} /></TableCell>
                                            <TableCell className="max-w-[360px]">
                                                {index.error ? (
                                                    <details>
                                                        <summary className="cursor-pointer text-xs text-destructive truncate">{index.error.split('\n').find((line) => line.trim()) ?? index.error}</summary>
                                                        <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-2 text-xs">{index.error}</pre>
                                                    </details>
                                                ) : '-'}
                                            </TableCell>
                                        </TableRow>
                                    );
                                })}
                            </TableBody>
                        </Table>
                    )}
                </CardContent>
            )}
        </Card>
    );
}
