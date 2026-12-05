import { PrismaClient, SweepRunStatus } from "@sourcebot/db";
import { env, sweepPlanSchema, sweepRunStatsSchema } from "@sourcebot/shared";
import { Express, Request, Response } from "express";
import { z } from "zod";
import { exportRunCsv, exportRunXlsx } from "./export.js";
import { validatePlan } from "./planValidation.js";
import { buildRunRelations, executeReadOnly, prepareQuery, QueryColumn, SqlValidationError } from "./sql.js";
import { SweepManager } from "./sweepManager.js";

/**
 * Internal endpoints for the web app. The web app authenticates the user and checks
 * access to the sweep before calling them (like the other worker endpoints).
 */
export const registerSweepRoutes = (app: Express, prisma: PrismaClient, manager: SweepManager | undefined) => {
    const requireManager = (res: Response) => {
        if (!manager) {
            res.status(409).json({ error: "Sweeps are disabled (SOURCEBOT_SWEEP_ENABLED=false)." });
            return undefined;
        }
        return manager;
    };

    app.post("/api/sweep/validate-plan", async (req: Request, res: Response) => {
        const parsed = z.object({ plan: z.unknown() }).safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: parsed.error.message });
            return;
        }
        res.status(200).json(await validatePlan(parsed.data.plan));
    });

    const runIdSchema = z.object({ runId: z.string().min(1) }).strict();

    app.post("/api/sweep/runs/start", async (req: Request, res: Response) => {
        const m = requireManager(res);
        const parsed = runIdSchema.safeParse(req.body);
        if (!m || !parsed.success) {
            if (m) {
                res.status(400).json({ error: parsed.error?.message });
            }
            return;
        }
        await m.enqueue(parsed.data.runId);
        res.status(200).json({ ok: true });
    });

    app.post("/api/sweep/runs/cancel", async (req: Request, res: Response) => {
        const m = requireManager(res);
        const parsed = runIdSchema.safeParse(req.body);
        if (!m || !parsed.success) {
            if (m) {
                res.status(400).json({ error: parsed.error?.message });
            }
            return;
        }
        await m.cancel(parsed.data.runId);
        res.status(200).json({ ok: true });
    });

    app.post("/api/sweep/runs/retry", async (req: Request, res: Response) => {
        const m = requireManager(res);
        const parsed = runIdSchema.safeParse(req.body);
        if (!m || !parsed.success) {
            if (m) {
                res.status(400).json({ error: parsed.error?.message });
            }
            return;
        }
        const run = await prisma.sweepRun.findUnique({ where: { id: parsed.data.runId } });
        if (!run) {
            res.status(404).json({ error: "Run not found" });
            return;
        }
        if (run.status !== SweepRunStatus.PARTIAL && run.status !== SweepRunStatus.FAILED) {
            res.status(409).json({ error: `Only PARTIAL or FAILED runs can be retried (the run is ${run.status}).` });
            return;
        }
        await prisma.sweepRun.update({ where: { id: run.id }, data: { status: SweepRunStatus.QUEUED, cancelRequested: false, finishedAt: null } });
        await m.enqueue(run.id, true);
        res.status(200).json({ ok: true });
    });

    app.post("/api/sweep/runs/query", async (req: Request, res: Response) => {
        const parsed = z.object({
            runId: z.string().min(1),
            sql: z.string().min(1),
            maxRows: z.number().int().min(0).max(10_000).default(200),
        }).strict().safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: parsed.error.message });
            return;
        }
        const { runId, sql, maxRows } = parsed.data;
        const run = await prisma.sweepRun.findUnique({ where: { id: runId } });
        if (!run) {
            res.status(404).json({ error: "Run not found" });
            return;
        }
        const planVersion = await prisma.sweepPlanVersion.findUniqueOrThrow({
            where: { sweepId_version: { sweepId: run.sweepId, version: run.planVersion } },
        });
        const plan = sweepPlanSchema.parse(planVersion.plan);
        const stats = run.stats ? sweepRunStatsSchema.parse(run.stats) : undefined;
        const derived = (stats?.derived ?? [])
            .filter((d) => !d.error)
            .map((d) => ({ name: d.name, columns: d.columns as QueryColumn[] }));

        try {
            const prepared = await prepareQuery(sql, buildRunRelations(runId, plan.stages.map((s) => s.name), derived), plan.params);
            const result = await executeReadOnly(prisma, prepared, {
                timeoutMs: env.SOURCEBOT_SWEEP_QUERY_TIMEOUT_MS,
                maxRows,
            });
            res.status(200).json(result);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            res.status(error instanceof SqlValidationError ? 400 : 422).json({ error: message });
        }
    });

    app.get("/api/sweep/runs/:runId/export", async (req: Request, res: Response) => {
        const parsed = z.object({
            format: z.enum(["xlsx", "csv"]).default("xlsx"),
            table: z.string().optional(),
        }).safeParse(req.query);
        if (!parsed.success) {
            res.status(400).json({ error: parsed.error.message });
            return;
        }
        const runId = req.params.runId;
        const run = await prisma.sweepRun.findUnique({ where: { id: runId } });
        if (!run) {
            res.status(404).json({ error: "Run not found" });
            return;
        }
        if (parsed.data.format === "csv") {
            const csv = await exportRunCsv(prisma, runId, parsed.data.table ?? "comparison");
            if (csv === undefined) {
                res.status(404).json({ error: `Unknown table "${parsed.data.table}"` });
                return;
            }
            res.setHeader("Content-Type", "text/csv; charset=utf-8");
            res.send(csv);
            return;
        }
        const buffer = await exportRunXlsx(prisma, runId);
        res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        res.send(buffer);
    });
};
