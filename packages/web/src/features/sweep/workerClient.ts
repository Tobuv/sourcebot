import 'server-only';

/**
 * Client for the backend's internal sweep endpoints. Callers must authenticate the user and
 * check access to the sweep before calling these functions.
 */

const WORKER_API_URL = 'http://localhost:3060';

export class WorkerError extends Error {
    constructor(message: string, readonly status: number) {
        super(message);
        this.name = 'WorkerError';
    }
}

const post = async <T>(path: string, body: unknown): Promise<T> => {
    let response: Response;
    try {
        response = await fetch(`${WORKER_API_URL}${path}`, {
            method: 'POST',
            body: JSON.stringify(body),
            headers: { 'Content-Type': 'application/json' },
        });
    } catch (error) {
        throw new WorkerError(`The backend worker is not reachable: ${error instanceof Error ? error.message : String(error)}`, 503);
    }
    const data = await response.json().catch(() => undefined) as (T & { error?: string }) | undefined;
    if (!response.ok) {
        throw new WorkerError(data?.error ?? `Worker request ${path} failed with ${response.status}`, response.status);
    }
    return data as T;
};

export type PlanValidationResult =
    | { ok: true; plan: unknown }
    | { ok: false; errors: string[] };

export const validatePlanWithWorker = (plan: unknown) =>
    post<PlanValidationResult>('/api/sweep/validate-plan', { plan });

export const startRunWithWorker = (runId: string) =>
    post<{ ok: true }>('/api/sweep/runs/start', { runId });

export const cancelRunWithWorker = (runId: string) =>
    post<{ ok: true }>('/api/sweep/runs/cancel', { runId });

export const retryRunWithWorker = (runId: string) =>
    post<{ ok: true }>('/api/sweep/runs/retry', { runId });

export type QueryColumn = { name: string; type: 'text' | 'numeric' | 'boolean' | 'jsonb' };
export type QueryResult = {
    columns: QueryColumn[];
    rows: Record<string, unknown>[];
    totalRows: number;
    truncated: boolean;
};

export const queryRunWithWorker = (runId: string, sql: string, maxRows: number) =>
    post<QueryResult>('/api/sweep/runs/query', { runId, sql, maxRows });

export const exportRunFromWorker = async (runId: string, format: 'xlsx' | 'csv', table?: string): Promise<Response> => {
    const params = new URLSearchParams({ format, ...(table ? { table } : {}) });
    const response = await fetch(`${WORKER_API_URL}/api/sweep/runs/${encodeURIComponent(runId)}/export?${params}`);
    if (!response.ok) {
        const data = await response.json().catch(() => undefined) as { error?: string } | undefined;
        throw new WorkerError(data?.error ?? `Export failed with ${response.status}`, response.status);
    }
    return response;
};
