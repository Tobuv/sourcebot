import { z } from "zod";
import { estimateModelCost, type ModelPricing } from "../cost";
import {
    FANOUT_OUTCOMES,
    MAX_ITEM_DETAILS_CHARS,
    type FanoutBatchState,
    type FanoutDecision,
    type FanoutEstimate,
    type FanoutEvidence,
    type FanoutFieldValue,
    type FanoutItemReport,
    type FanoutItemState,
    type FanoutOutcome,
    type FanOutOutputField,
    type FanoutToolMode,
} from "./types";

/**
 * Pure helpers of the fan_out tool: reading item lists, building the
 * sub-agents' report schema, exporting results and estimating costs.
 */

/** An item ready to be stored. */
export type NormalizedItem = {
    key: string;
    repo?: string;
    /** The item as given (all its fields): the details the sub-agent receives. */
    input: Record<string, unknown>;
};

/** What a batch does, stored with it (`DeepSearchFanoutBatch.spec`). */
export type FanoutBatchSpec = {
    /** 1-based number of the batch in its question; names the results files. */
    number: number;
    task: string;
    outputFields: FanOutOutputField[];
    tools: FanoutToolMode;
    maxStepsPerItem: number;
    /** Indexes of the items run first, for the user to review (empty when no pilot runs). */
    pilotIndices: number[];
    /**
     * Set when the batch waits for the user's approval before any item runs:
     * a small batch over the review threshold, whose pilot would be the whole
     * batch. Its estimate comes from the question's earlier batches.
     */
    approveFirst?: boolean;
    /** Items run by the question's earlier batches (set with `approveFirst`). */
    previousItems?: number;
    /** The language model of the sub-agents. */
    modelKey: string;
    /** The branch, tag or commit the sub-agents work on (items may override it with their `ref` field). */
    ref?: string;
    /** Set when the pilot finished: what running the rest takes. */
    estimate?: FanoutEstimate;
    /** Set when the batch stopped at its time limit. */
    timedOut?: boolean;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Parses CSV or TSV text (RFC 4180): fields may be quoted, and quoted fields
 * may contain separators, line breaks and doubled quotes. Empty lines are
 * skipped.
 */
export const parseDelimited = (text: string, separator: ',' | '\t'): string[][] => {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = '';
    let inQuotes = false;
    let quoted = false;
    // Skip a byte order mark.
    let index = text.charCodeAt(0) === 0xfeff ? 1 : 0;
    const endRow = () => {
        row.push(field);
        if (!(row.length === 1 && row[0].trim() === '' && !quoted)) {
            rows.push(row);
        }
        row = [];
        field = '';
        quoted = false;
    };
    for (; index < text.length; index++) {
        const char = text[index];
        if (inQuotes) {
            if (char === '"') {
                if (text[index + 1] === '"') {
                    field += '"';
                    index++;
                } else {
                    inQuotes = false;
                }
            } else {
                field += char;
            }
        } else if (char === '"' && field === '') {
            inQuotes = true;
            quoted = true;
        } else if (char === separator) {
            row.push(field);
            field = '';
        } else if (char === '\n' || char === '\r') {
            if (char === '\r' && text[index + 1] === '\n') {
                index++;
            }
            endRow();
        } else {
            field += char;
        }
    }
    if (field !== '' || row.length > 0 || quoted) {
        endRow();
    }
    return rows;
};

/** Reads the items listed in an exported file: CSV/TSV with a header row, or a JSON array. */
export const parseItemsFile = (name: string, content: string): { items: Record<string, unknown>[] } | { error: string } => {
    const extension = name.split('.').pop()?.toLowerCase();
    if (extension === 'json') {
        let data: unknown;
        try {
            data = JSON.parse(content);
        } catch {
            return { error: `"${name}" is not valid JSON.` };
        }
        const list = Array.isArray(data)
            ? data
            : isRecord(data) && Array.isArray(data.items) ? data.items : undefined;
        if (!list) {
            return { error: `"${name}" must contain a JSON array of items (or an object with an "items" array).` };
        }
        return { items: list.map((element) => isRecord(element) ? element : { value: element }) };
    }
    if (extension === 'csv' || extension === 'tsv') {
        const rows = parseDelimited(content, extension === 'tsv' ? '\t' : ',');
        if (rows.length < 2) {
            return { error: `"${name}" has no items: it needs a header row and one row per item.` };
        }
        const header = rows[0].map((column) => column.trim());
        if (header.some((column) => column === '') || new Set(header).size !== header.length) {
            return { error: `The header row of "${name}" must name every column, without duplicates.` };
        }
        return {
            items: rows.slice(1).map((row) => Object.fromEntries(header.map((column, index) => [column, row[index] ?? '']))),
        };
    }
    return { error: `"${name}" is not a CSV, TSV or JSON file.` };
};

const toText = (value: unknown) =>
    (typeof value === 'string' || typeof value === 'number') && String(value).trim() !== ''
        ? String(value).trim()
        : undefined;

export const listSome = (values: string[], max = 10) =>
    `${values.slice(0, max).join(', ')}${values.length > max ? ` and ${values.length - max} more` : ''}`;

/**
 * Validates the items of a batch and gives each a key (its `key` field, or
 * its position). Items need a repository when their sub-agents use tools.
 */
export const normalizeItems = (
    raw: Record<string, unknown>[],
    { requireRepo, maxItems }: { requireRepo: boolean, maxItems: number },
): { items: NormalizedItem[] } | { error: string } => {
    if (raw.length === 0) {
        return { error: 'The batch has no items.' };
    }
    if (raw.length > maxItems) {
        return { error: `The batch has ${raw.length} items; at most ${maxItems} are allowed. Narrow the list or split the work.` };
    }

    const items: NormalizedItem[] = [];
    const seenKeys = new Set<string>();
    const duplicateKeys = new Set<string>();
    const longKeys: string[] = [];
    const withoutRepo: string[] = [];
    const tooLong: string[] = [];
    raw.forEach((fields, index) => {
        const key = toText(fields.key) ?? String(index + 1);
        if (key.length > 200) {
            longKeys.push(String(index + 1));
        }
        if (seenKeys.has(key)) {
            duplicateKeys.add(key);
        }
        seenKeys.add(key);
        const repo = toText(fields.repo);
        if (requireRepo && !repo) {
            withoutRepo.push(key);
        }
        if (JSON.stringify(fields).length > MAX_ITEM_DETAILS_CHARS) {
            tooLong.push(key);
        }
        items.push({ key, ...(repo ? { repo } : {}), input: fields });
    });

    if (duplicateKeys.size > 0) {
        return { error: `Item keys must be unique; duplicated: ${listSome([...duplicateKeys])}.` };
    }
    if (longKeys.length > 0) {
        return { error: `Item keys must be at most 200 characters (items ${listSome(longKeys)}).` };
    }
    if (withoutRepo.length > 0) {
        return { error: `Every item needs a "repo" when the sub-agents use tools; missing for: ${listSome(withoutRepo)}. Use tools "none" for items that are not about a repository.` };
    }
    if (tooLong.length > 0) {
        return { error: `The details of an item must be at most ${MAX_ITEM_DETAILS_CHARS} characters (too long: ${listSome(tooLong)}). Give paths or names instead of code: the sub-agents can read the code themselves.` };
    }
    return { items };
};

/** Picks the pilot items spread over the list (the list is often sorted, e.g. by team). */
export const selectPilotIndices = (total: number, size: number): number[] => {
    const count = Math.min(total, size);
    if (count <= 1) {
        return count === 1 ? [0] : [];
    }
    return [...new Set(Array.from({ length: count }, (_, index) => Math.round(index * (total - 1) / (count - 1))))];
};

const fieldValueSchema = (field: FanOutOutputField) => {
    const schema = field.values
        ? z.enum(field.values as [string, ...string[]])
        : field.type === 'number'
            ? z.number()
            : field.type === 'boolean'
                ? z.boolean()
                : z.string().max(2_000);
    return schema.nullable().describe(field.description);
};

/** The input schema of the tool the sub-agent reports its item's result with. */
export const buildReportSchema = (outputFields: FanOutOutputField[]) => z.object({
    outcome: z.enum(FANOUT_OUTCOMES).describe('"answered": you completed the task for this item. "not_found": what the task looks for does not exist in this item. "unclear": the code does not allow a confident answer (explain why in notes).'),
    fields: z.object(Object.fromEntries(outputFields.map((field) => [field.name, fieldValueSchema(field)])))
        .describe('The requested fields. Use null for a field you could not determine.'),
    evidence: z.array(z.object({
        path: z.string().min(1).describe('File path relative to the repository root.'),
        startLine: z.number().int().positive().optional().describe('First relevant line (1-based).'),
        endLine: z.number().int().positive().optional().describe('Last relevant line (1-based).'),
        note: z.string().max(300).optional().describe('What this location shows.'),
    })).max(20).describe('The code locations that support the answer: files you read, with line ranges.'),
    notes: z.string().max(2_000).optional().describe('Anything the requester should know: assumptions, doubts, related findings.'),
});
export type ReportInput = z.infer<ReturnType<typeof buildReportSchema>>;

/** Turns a validated report into the stored result, checking the evidence against the files the sub-agent saw. */
export const toItemReport = (report: ReportInput, wasSeen: (path: string) => boolean): FanoutItemReport => ({
    outcome: report.outcome,
    fields: report.fields as Record<string, FanoutFieldValue>,
    evidence: report.evidence.map((location) => {
        const path = location.path.replace(/^\/+/, '');
        return { ...location, path, verified: wasSeen(path) };
    }),
    ...(report.notes ? { notes: report.notes } : {}),
});

/** One item with its result, as exported. */
export type ResultRow = {
    index: number;
    key: string;
    repo?: string;
    input: Record<string, unknown>;
    state: FanoutItemState;
    report?: FanoutItemReport;
    error?: string;
};

export const formatLocation = (location: Pick<FanoutEvidence, 'path' | 'startLine' | 'endLine'>) =>
    `${location.path}${location.startLine
        ? `:${location.startLine}${location.endLine && location.endLine !== location.startLine ? `-${location.endLine}` : ''}`
        : ''}`;

const formatValue = (value: FanoutFieldValue | undefined) => value === null || value === undefined ? '' : String(value);

/** Escapes a CSV cell. Cells that would start a spreadsheet formula are prefixed with a quote. */
export const escapeCsvCell = (value: string) => {
    const safe = /^[=+\-@\t\r]/.test(value) && !/^[-+]?\d+(\.\d+)?$/.test(value) ? `'${value}` : value;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** The columns of the results CSV. */
export const getResultColumns = (outputFields: FanOutOutputField[]) => [
    'key', 'repo', 'state', 'outcome',
    ...outputFields.map((field) => field.name),
    'evidence', 'unverified_evidence', 'notes', 'error',
];

/** The results of a batch as CSV: one row per item, in the order of the items. */
export const toResultsCsv = (outputFields: FanOutOutputField[], rows: ResultRow[]) => {
    const lines = [getResultColumns(outputFields).map(escapeCsvCell).join(',')];
    for (const row of rows) {
        const evidence = row.report?.evidence ?? [];
        lines.push([
            row.key,
            row.repo ?? '',
            row.state.toLowerCase(),
            row.report?.outcome ?? '',
            ...outputFields.map((field) => formatValue(row.report?.fields[field.name])),
            evidence.filter((location) => location.verified).map(formatLocation).join('; '),
            evidence.filter((location) => !location.verified).map(formatLocation).join('; '),
            row.report?.notes ?? '',
            row.error ?? '',
        ].map(escapeCsvCell).join(','));
    }
    return `${lines.join('\n')}\n`;
};

/** The results of a batch as JSON, with each item's details. */
export const toResultsJson = (rows: ResultRow[]) => JSON.stringify(rows.map((row) => ({
    key: row.key,
    repo: row.repo ?? null,
    state: row.state.toLowerCase(),
    outcome: row.report?.outcome ?? null,
    fields: row.report?.fields ?? null,
    evidence: row.report?.evidence ?? [],
    notes: row.report?.notes ?? null,
    error: row.error ?? null,
    input: row.input,
})), null, 2);

export type ResultStats = {
    done: number;
    failed: number;
    skipped: number;
    outcomes: Record<FanoutOutcome, number>;
    unverifiedEvidence: number;
};

export const getResultStats = (rows: Pick<ResultRow, 'state' | 'report'>[]): ResultStats => {
    const stats: ResultStats = {
        done: 0,
        failed: 0,
        skipped: 0,
        outcomes: { answered: 0, not_found: 0, unclear: 0 },
        unverifiedEvidence: 0,
    };
    for (const row of rows) {
        if (row.state === 'DONE') {
            stats.done += 1;
        } else if (row.state === 'FAILED') {
            stats.failed += 1;
        } else {
            stats.skipped += 1;
        }
        if (row.report) {
            stats.outcomes[row.report.outcome] += 1;
            stats.unverifiedEvidence += row.report.evidence.filter((location) => !location.verified).length;
        }
    }
    return stats;
};

const truncate = (text: string, max: number) => text.length > max ? `${text.slice(0, max)}…` : text;

/** The revision an item's sub-agent works on: the item's `ref` field, else the batch's. */
export const getItemRef = (input: Record<string, unknown>, batchRef?: string): string | undefined => {
    const itemRef = typeof input.ref === 'string' ? input.ref.trim() : '';
    return itemRef || batchRef?.trim() || undefined;
};

/** One line per item, for results given to the agent inline. */
export const formatResultLine = (row: ResultRow, outputFields: FanOutOutputField[]) => {
    const itemRef = getItemRef(row.input);
    const repo = row.repo && itemRef ? `${row.repo}@${itemRef}` : row.repo;
    const label = `${row.key}${repo && repo !== row.key ? ` (${repo})` : ''}`;
    if (row.state === 'FAILED') {
        return `- ${label}: failed: ${truncate(row.error ?? 'unknown error', 200)}`;
    }
    if (!row.report) {
        return `- ${label}: not run`;
    }
    const fields = outputFields.map((field) => `${field.name}=${JSON.stringify(row.report!.fields[field.name] ?? null)}`).join('; ');
    const evidence = row.report.evidence.filter((location) => location.verified).map(formatLocation);
    const unverified = row.report.evidence.filter((location) => !location.verified).map(formatLocation);
    return [
        `- ${label}: ${row.report.outcome}; ${fields}`,
        evidence.length > 0 ? `; evidence: ${evidence.join(', ')}` : '',
        unverified.length > 0 ? `; unverified evidence (not read by the sub-agent): ${unverified.join(', ')}` : '',
        row.report.notes ? `; notes: ${truncate(row.report.notes.replace(/\s+/g, ' '), 300)}` : '',
    ].join('');
};

/** Batches up to this many items give their results to the agent inline. */
export const MAX_INLINE_RESULTS = 20;

/**
 * The result of a fan_out call as given to the agent: statistics, the
 * results files and, for small batches (or a pilot), the results themselves.
 */
export const formatBatchResultForAgent = ({
    description,
    state,
    decision,
    rows,
    outputFields,
    artifacts,
    timedOut,
    ref,
}: {
    description: string;
    state: FanoutBatchState;
    decision?: FanoutDecision;
    rows: ResultRow[];
    outputFields: FanOutOutputField[];
    artifacts: { id: string, name: string }[];
    /** Whether the batch stopped at its time limit. */
    timedOut?: boolean;
    /** The batch's branch, tag or commit. */
    ref?: string;
}) => {
    const stats = getResultStats(rows);
    const ran = rows.filter((row) => row.state === 'DONE' || row.state === 'FAILED');
    const lines: string[] = [];

    if (state === 'CANCELED') {
        return `The batch "${description}" was canceled.`;
    }

    if (state === 'DECLINED') {
        const notRun = rows.length - ran.length;
        // Small batches are reviewed before any item runs (no pilot).
        const hasPilot = ran.length > 0;
        const reviewed = hasPilot
            ? `the results of the first ${ran.length} items of "${description}" (the pilot)`
            : `the batch "${description}" (${rows.length} items) before it ran`;
        if (decision?.action === 'adjust') {
            lines.push(
                `The user reviewed ${reviewed} and asked for changes before running ${hasPilot ? `the remaining ${notRun}` : 'it'}:`,
                `"${decision.comment ?? ''}"`,
                '',
                `Call fan_out again with an adjusted task, output fields or items${hasPilot ? ' (the pilot items run again)' : ''}, unless the comment asks for something else.`,
            );
        } else {
            lines.push(
                decision?.action === 'expired'
                    ? `Nobody approved running ${hasPilot ? `the remaining ${notRun} items of "${description}"` : `the batch "${description}" (${rows.length} items)`} in time, so ${hasPilot ? 'they were' : 'it was'} not run.`
                    : `The user reviewed ${reviewed} and chose not to run ${hasPilot ? `the remaining ${notRun}` : 'it'}.`,
                `Do not run this batch again. Answer with what you have${hasPilot ? ', using the pilot results below,' : ''} and say that the batch was not run${hasPilot ? ' in full' : ''}.`,
            );
        }
        if (hasPilot) {
            lines.push('', 'Pilot results:', ...ran.map((row) => formatResultLine(row, outputFields)));
        }
        return lines.join('\n');
    }

    lines.push(`The batch "${description}" finished: ${rows.length} items, ${stats.done} done, ${stats.failed} failed${stats.skipped > 0 ? `, ${stats.skipped} not run` : ''}.`);
    const itemRefs = rows.some((row) => getItemRef(row.input) !== undefined);
    if (ref || itemRefs) {
        lines.push(`The sub-agents worked on ${ref ? `"${ref}"` : 'the default branch'}${itemRefs ? ' (or the item\'s own ref, shown as repo@ref)' : ''}: read the evidence at that revision (read_file with \`ref\`).`);
    }
    if (timedOut) {
        lines.push('It stopped at its time limit: the items that were not run are listed as "skipped" in the results.');
    }
    lines.push(`Outcomes: ${FANOUT_OUTCOMES.map((outcome) => `${outcome} ${stats.outcomes[outcome]}`).join(', ')}.`);
    if (stats.unverifiedEvidence > 0) {
        lines.push(`${stats.unverifiedEvidence} evidence locations are in files the sub-agents did not read: they are listed separately (unverified_evidence) and must be checked before you rely on them.`);
    }
    if (artifacts.length > 0) {
        lines.push(
            '',
            `Results files (listed to the user below the answer): ${artifacts.map((artifact) => `${artifact.name} (id ${artifact.id})`).join(', ')}.`,
            `Columns of the CSV: ${getResultColumns(outputFields).join(', ')}. The JSON has the same data per item, plus the item's details (input).`,
        );
    }

    if (rows.length <= MAX_INLINE_RESULTS) {
        lines.push('', 'Results:', ...rows.map((row) => formatResultLine(row, outputFields)));
    } else {
        const failed = rows.filter((row) => row.state === 'FAILED');
        if (failed.length > 0) {
            lines.push('', 'Failed items:', ...failed.slice(0, 10).map((row) => formatResultLine(row, outputFields)));
            if (failed.length > 10) {
                lines.push(`… and ${failed.length - 10} more (see the results file).`);
            }
        }
        lines.push(
            '',
            `The results are too many to list here. Group, count and compare them with run_analysis (e.g. \`const rows = JSON.parse(await sb.readArtifact('${artifacts.find((artifact) => artifact.name.endsWith('.json'))?.name ?? 'results.json'}'))\`) instead of reading them with read_artifact.`,
        );
    }
    lines.push('', 'Read the evidence of the findings you report (read_file) before citing it in the answer.');
    return lines.join('\n');
};

/** Usage and duration of one pilot item, to estimate the rest of the batch. */
export type PilotItemUsage = {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    durationMs: number;
};

/** Estimates what running the remaining items takes from the pilot items. */
export const estimateRemaining = ({
    pilot,
    remainingItems,
    concurrency,
    pricing,
    quotaWeight,
}: {
    pilot: PilotItemUsage[];
    remainingItems: number;
    concurrency: number;
    pricing?: ModelPricing;
    quotaWeight: number;
}): FanoutEstimate => {
    const count = Math.max(pilot.length, 1);
    const average = (value: (item: PilotItemUsage) => number) => pilot.reduce((sum, item) => sum + value(item), 0) / count;
    const usage = {
        inputTokens: Math.round(average((item) => item.inputTokens) * remainingItems),
        cachedInputTokens: Math.round(average((item) => item.cachedInputTokens) * remainingItems),
        outputTokens: Math.round(average((item) => item.outputTokens) * remainingItems),
    };
    return {
        remainingItems,
        tokensPerItem: Math.round(average((item) => item.inputTokens + item.outputTokens)),
        tokens: usage.inputTokens + usage.outputTokens,
        cost: pricing ? [estimateModelCost(usage, pricing)] : [],
        durationMs: Math.round(average((item) => item.durationMs) * Math.ceil(remainingItems / Math.max(concurrency, 1))),
        quota: Math.round(remainingItems * quotaWeight * 100) / 100,
    };
};
