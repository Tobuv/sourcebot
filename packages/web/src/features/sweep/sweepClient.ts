'use client';

import { useQuery } from "@tanstack/react-query";
import type { SweepRecordView, SweepView } from "./sweep.server";

export type { SweepView, SweepRecordView };
export type SweepRunView = SweepView['runs'][number];
export type SweepColumn = { name: string; type: 'text' | 'numeric' | 'boolean' | 'jsonb' };

export class SweepApiError extends Error {
    constructor(message: string, readonly status: number) {
        super(message);
    }
}

export const sweepFetch = async <T>(url: string, init?: RequestInit): Promise<T> => {
    const response = await fetch(url, {
        ...init,
        headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    });
    const data = await response.json().catch(() => undefined) as (T & { message?: string }) | undefined;
    if (!response.ok) {
        throw new SweepApiError(data?.message ?? `Request failed with ${response.status}`, response.status);
    }
    return data as T;
};

export const isRunActive = (run?: { status: string }) => run?.status === 'QUEUED' || run?.status === 'RUNNING';

/** The chat's sweep. Polls while a run is active. */
export const useChatSweep = (chatId: string | undefined) => useQuery({
    queryKey: ['sweep', 'by-chat', chatId],
    queryFn: () => sweepFetch<{ enabled: boolean; view: SweepView | null }>(`/api/sweeps/by-chat/${encodeURIComponent(chatId!)}`),
    enabled: !!chatId,
    refetchInterval: (query) => isRunActive(query.state.data?.view?.runs[0]) ? 2000 : false,
});

export const useSweep = (sweepId: string) => useQuery({
    queryKey: ['sweep', sweepId],
    queryFn: () => sweepFetch<SweepView>(`/api/sweeps/${encodeURIComponent(sweepId)}`),
    refetchInterval: (query) => isRunActive(query.state.data?.runs[0]) ? 2000 : false,
});

export const useSampleRecords = (runId: string | undefined, stage: string | undefined, perRepo: number) => useQuery({
    queryKey: ['sweep', 'sample', runId, stage, perRepo],
    queryFn: () => sweepFetch<{ total: number; records: SweepRecordView[] }>(
        `/api/sweeps/runs/${encodeURIComponent(runId!)}/records?${new URLSearchParams({ stage: stage!, sample: String(perRepo) })}`),
    enabled: !!runId && !!stage,
    staleTime: Infinity,
});

export const useRecords = (runId: string, stage: string | undefined, filter: { repo?: string; path?: string }, page: number, pageSize: number) => useQuery({
    queryKey: ['sweep', 'records', runId, stage, filter.repo, filter.path, page, pageSize],
    queryFn: () => sweepFetch<{ total: number; records: SweepRecordView[] }>(
        `/api/sweeps/runs/${encodeURIComponent(runId)}/records?${new URLSearchParams({
            stage: stage!,
            page: String(page),
            pageSize: String(pageSize),
            ...(filter.repo ? { repo: filter.repo } : {}),
            ...(filter.path ? { path: filter.path } : {}),
        })}`),
    enabled: !!stage,
});

export type SweepCoverageDetails = {
    files: { repo: string | null; commit: string | null; stage: string; path: string; status: string; reason: string | null; message: string | null; expectedCount: number | null; actualCount: number | null }[];
    zeroRecordFiles: { repo: string | null; commit: string | null; stage: string; path: string; expectedCount: number | null }[];
    candidates: { repo: string | null; commit: string | null; path: string; explainedBy: string | null }[];
};

export const useCoverageDetails = (runId: string | undefined) => useQuery({
    queryKey: ['sweep', 'coverage', runId],
    queryFn: () => sweepFetch<SweepCoverageDetails>(`/api/sweeps/runs/${encodeURIComponent(runId!)}/coverage`),
    enabled: !!runId,
    staleTime: Infinity,
});

export type SweepDerivedRows = { columns: SweepColumn[]; error: string | null; total: number; rows: Record<string, unknown>[] };

export const useDerivedRows = (runId: string | undefined, name: string | undefined, page: number, pageSize: number) => useQuery({
    queryKey: ['sweep', 'derived', runId, name, page, pageSize],
    queryFn: () => sweepFetch<SweepDerivedRows>(
        `/api/sweeps/runs/${encodeURIComponent(runId!)}/derived?${new URLSearchParams({ name: name!, page: String(page), pageSize: String(pageSize) })}`),
    enabled: !!runId && !!name,
    staleTime: Infinity,
});

export const exportUrl = (runId: string, format: 'xlsx' | 'csv', table?: string) =>
    `/api/sweeps/runs/${encodeURIComponent(runId)}/export?${new URLSearchParams({ format, ...(table ? { table } : {}) })}`;
