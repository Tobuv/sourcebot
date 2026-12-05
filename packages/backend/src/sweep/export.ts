import { PrismaClient } from "@sourcebot/db";
import { sweepPlanSchema, sweepRunStatsSchema } from "@sourcebot/shared";
import ExcelJS from "exceljs";

const MAX_SHEET_ROWS = 1_000_000;

/**
 * Prevents spreadsheet formula injection: cells starting with = + - @ tab or CR are
 * prefixed with a single quote so that they are shown as text.
 */
export const escapeCell = (value: unknown): string | number | boolean | null => {
    if (value === null || value === undefined) {
        return null;
    }
    if (typeof value === "number" || typeof value === "boolean") {
        return value;
    }
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
};

const csvCell = (value: unknown): string => {
    const escaped = escapeCell(value);
    if (escaped === null) {
        return "";
    }
    const text = String(escaped);
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

type Table = { name: string; columns: string[]; rows: unknown[][] };

const loadTables = async (prisma: PrismaClient, runId: string): Promise<Table[]> => {
    const run = await prisma.sweepRun.findUniqueOrThrow({ where: { id: runId }, include: { repos: { orderBy: { repoName: "asc" } } } });
    const planVersion = await prisma.sweepPlanVersion.findUniqueOrThrow({
        where: { sweepId_version: { sweepId: run.sweepId, version: run.planVersion } },
    });
    const plan = sweepPlanSchema.parse(planVersion.plan);
    const stats = run.stats ? sweepRunStatsSchema.parse(run.stats) : null;
    const reposById = new Map(run.repos.map((r) => [r.repoId, r.repoName]));
    const tables: Table[] = [];

    tables.push({
        name: "summary",
        columns: ["item", "value"],
        rows: [
            ["title", plan.title],
            ["run", run.id],
            ["plan version", run.planVersion],
            ["status", run.status],
            ["finished at", run.finishedAt?.toISOString() ?? null],
            ["comparison", plan.comparison.description],
            ...(stats ? Object.entries(stats)
                .filter(([key]) => key !== "derived")
                .map(([key, value]) => [key, typeof value === "object" ? JSON.stringify(value) : value]) : []),
        ],
    });

    for (const step of stats?.derived ?? []) {
        const rows = await prisma.sweepDerived.findMany({ where: { runId, name: step.name }, orderBy: { rowNo: "asc" }, take: MAX_SHEET_ROWS });
        const columns = step.columns.map((c) => c.name);
        tables.push({
            name: step.name,
            columns: step.error ? ["error"] : columns,
            rows: step.error ? [[step.error]] : rows.map((r) => columns.map((c) => (r.data as Record<string, unknown>)[c] ?? null)),
        });
    }

    for (const stage of plan.stages) {
        const records = await prisma.sweepRecord.findMany({
            where: { runId, stage: stage.name },
            orderBy: [{ repoName: "asc" }, { path: "asc" }, { lineStart: "asc" }],
            take: MAX_SHEET_ROWS,
        });
        const fields = [...new Set(records.flatMap((r) => Object.keys(r.data as Record<string, unknown>)))];
        tables.push({
            name: `records_${stage.name}`,
            columns: ["repo", "commit", "path", "line_start", "line_end", ...fields],
            rows: records.map((r) => [
                r.repoName, r.commit, r.path, r.lineStart, r.lineEnd,
                ...fields.map((f) => (r.data as Record<string, unknown>)[f] ?? null),
            ]),
        });
    }

    tables.push({
        name: "coverage",
        columns: ["repo", "commit", "status", "gap", "files_in_scope", "processed", "skipped", "errors", "count_mismatch", "zero_records", "records", "out_of_scope_candidates", "unexplained_candidates", "error"],
        rows: run.repos.map((r) => [
            r.repoName, r.commit, r.status, r.gapReason, r.filesInScope, r.processed, r.skipped, r.errors,
            r.countMismatch, r.zeroRecords, r.records, r.outOfScopeCandidates, r.unexplainedCandidates, r.error,
        ]),
    });

    const files = await prisma.sweepFile.findMany({
        where: { runId, status: { not: "PROCESSED" } },
        orderBy: [{ repoId: "asc" }, { path: "asc" }],
        take: MAX_SHEET_ROWS,
    });
    tables.push({
        name: "files_not_processed",
        columns: ["repo", "stage", "path", "status", "reason", "message", "expected_count", "actual_count"],
        rows: files.map((f) => [reposById.get(f.repoId) ?? f.repoId, f.stage, f.path, f.status, f.reason, f.message, f.expectedCount, f.actualCount]),
    });

    const candidates = await prisma.sweepScopeCandidate.findMany({
        where: { runId, inScope: false },
        orderBy: [{ repoId: "asc" }, { path: "asc" }],
        take: MAX_SHEET_ROWS,
    });
    tables.push({
        name: "out_of_scope_candidates",
        columns: ["repo", "path", "explained_by"],
        rows: candidates.map((c) => [reposById.get(c.repoId) ?? c.repoId, c.path, c.explainedBy]),
    });

    return tables;
};

export const exportRunXlsx = async (prisma: PrismaClient, runId: string): Promise<Buffer> => {
    const tables = await loadTables(prisma, runId);
    const workbook = new ExcelJS.Workbook();
    const usedNames = new Set<string>();
    for (const table of tables) {
        // Sheet names: max 31 characters, unique, no []:*?/\
        let name = table.name.replace(/[[\]:*?/\\]/g, "_").slice(0, 31);
        for (let i = 2; usedNames.has(name); i++) {
            name = `${table.name.slice(0, 28)}_${i}`;
        }
        usedNames.add(name);
        const sheet = workbook.addWorksheet(name);
        sheet.addRow(table.columns);
        sheet.getRow(1).font = { bold: true };
        for (const row of table.rows) {
            sheet.addRow(row.map(escapeCell));
        }
    }
    return Buffer.from(await workbook.xlsx.writeBuffer());
};

export const exportRunCsv = async (prisma: PrismaClient, runId: string, tableName: string): Promise<string | undefined> => {
    const table = (await loadTables(prisma, runId)).find((t) => t.name === tableName);
    if (!table) {
        return undefined;
    }
    // BOM so that spreadsheet applications detect UTF-8.
    return "﻿" + [table.columns, ...table.rows].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
};
