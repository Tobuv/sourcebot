import { PrismaClient } from "@sourcebot/db";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { buildRunRelations, executeReadOnly, prepareQuery, SqlValidationError } from "./sql.js";

const relations = buildRunRelations("run1", ["parameters"], []);

const rejects = async (sql: string, message?: RegExp) => {
    const promise = prepareQuery(sql, relations, { commonRepo: "infra/common" });
    await expect(promise).rejects.toBeInstanceOf(SqlValidationError);
    if (message) {
        await expect(promise).rejects.toThrow(message);
    }
};

describe("prepareQuery validation", () => {
    test("accepts typical analysis queries", async () => {
        const sql = await prepareQuery(`
            WITH v AS (
                SELECT p.data->>'param' AS param, sweep_hash(p.data->'validators') AS h, p.repo
                FROM parameters p
            )
            SELECT param, count(DISTINCT h) AS variants, count(DISTINCT repo) AS repos
            FROM v
            WHERE repo <> sweep_param('commonRepo')
            GROUP BY param
            HAVING count(DISTINCT h) > 1
            ORDER BY repos DESC`, relations, { commonRepo: "infra/common" });
        expect(sql).toContain(`"SweepRecord"`);
        expect(sql).toContain(`'infra/common'`);
        expect(sql).not.toContain("sweep_param");
        // Unreferenced relations are not injected.
        expect(sql).not.toContain(`"SweepFile"`);
    });

    test("allows lateral jsonb functions and casts", async () => {
        await prepareQuery(`SELECT e->>'type', (e->>'max')::int FROM parameters p, jsonb_array_elements(p.data->'validators') e`, relations);
    });

    test("rejects application tables and schema qualified names", async () => {
        await rejects(`SELECT * FROM "User"`, /Unknown relation "User"/);
        await rejects(`SELECT * FROM "SweepRecord"`, /Unknown relation/);
        await rejects(`SELECT * FROM public.records`, /Schema qualified/);
        await rejects(`SELECT * FROM pg_catalog.pg_user`, /Schema qualified/);
        await rejects(`SELECT * FROM pg_shadow`, /Unknown relation/);
    });

    test("rejects dangerous functions", async () => {
        await rejects(`SELECT pg_read_file('/etc/passwd')`, /pg_read_file/);
        await rejects(`SELECT pg_catalog.pg_read_file('/etc/passwd')`, /pg_read_file/);
        await rejects(`SELECT set_config('statement_timeout', '0', false)`, /set_config/);
        await rejects(`SELECT * FROM dblink('x', 'select 1') AS t(a int)`, /dblink/);
        await rejects(`SELECT lo_import('/etc/passwd')`, /lo_import/);
        await rejects(`SELECT pg_sleep(100)`, /pg_sleep/);
        await rejects(`SELECT current_setting('data_directory')`, /current_setting/);
    });

    test("rejects non-select statements and side effects", async () => {
        await rejects(`DELETE FROM records`, /Only SELECT/);
        await rejects(`SELECT 1; SELECT 2`, /Exactly one/);
        await rejects(`WITH d AS (DELETE FROM records RETURNING *) SELECT * FROM d`, /WITH queries must be SELECT|not allowed/);
        await rejects(`SELECT * INTO newtable FROM records`, /SELECT INTO/);
        await rejects(`SELECT * FROM records FOR UPDATE`, /Locking/);
        await rejects(`COPY records TO '/tmp/x'`, /Only SELECT/);
        await rejects(`SET statement_timeout = 0`, /Only SELECT/);
    });

    test("rejects catalog probing casts, session functions and parameters", async () => {
        await rejects(`SELECT 'pg_authid'::regclass`, /regclass/);
        await rejects(`SELECT current_user`, /SQLValueFunction/);
        await rejects(`SELECT $1`, /ParamRef/);
    });

    test("rejects shadowing run relations and unknown parameters", async () => {
        await rejects(`WITH records AS (SELECT 1) SELECT * FROM records`, /reserved/);
        await rejects(`SELECT sweep_param('nope')`, /Unknown plan parameter/);
        await rejects(`SELECT sweep_param(1)`, /single string literal/);
    });

    test("syntax errors", async () => {
        await rejects(`SELEC 1`, /syntax/);
    });
});

const DATABASE_URL = process.env.DATABASE_URL;

describe.skipIf(!DATABASE_URL)("executeReadOnly (database)", () => {
    // The describe body runs even when skipped, so only create the client when a database is configured.
    const prisma = DATABASE_URL ? new PrismaClient({ datasources: { db: { url: DATABASE_URL } } }) : (undefined as unknown as PrismaClient);
    let orgId: number;
    let runId: string;
    let otherRunId: string;

    beforeAll(async () => {
        const org = await prisma.org.create({ data: { name: `sweep-sql-test-${Date.now()}` } });
        orgId = org.id;
        const user = await prisma.user.create({ data: { email: `sweep-sql-test-${Date.now()}@example.com` } });
        const sweep = await prisma.sweep.create({ data: { orgId, createdById: user.id, title: "t" } });
        const makeRun = async (param: string) => {
            const run = await prisma.sweepRun.create({
                data: {
                    sweepId: sweep.id, planVersion: 1, confirmedPlanHash: "h", confirmedById: user.id,
                    confirmedAt: new Date(), repoIds: [1],
                    repos: { create: { repoId: 1, repoName: "a/b" } },
                },
            });
            await prisma.sweepRecord.createMany({
                data: [1, 2].map((i) => ({
                    runId: run.id, stage: "parameters", repoId: 1, repoName: "a/b", commit: "c", path: "x.xml",
                    lineStart: i, lineEnd: i, raw: "secret", data: { param: param, n: i, v: [{ t: "x" }] }, dataHash: "h",
                })),
            });
            return run.id;
        };
        runId = await makeRun("age");
        otherRunId = await makeRun("other-run");
        afterAll(async () => {
            await prisma.org.delete({ where: { id: orgId } });
            await prisma.user.delete({ where: { id: user.id } });
            await prisma.$disconnect();
        });
    });

    test("only sees the current run, applies limits and hashes jsonb", async () => {
        const rel = buildRunRelations(runId, ["parameters"], []);
        const sql = await prepareQuery(`SELECT data->>'param' AS param, (data->>'n')::int AS n, sweep_hash(data->'v') AS h, data FROM parameters ORDER BY n`, rel);
        const result = await executeReadOnly(prisma, sql, { timeoutMs: 5000, maxRows: 1 });
        expect(result.totalRows).toBe(2);
        expect(result.truncated).toBe(true);
        expect(result.rows).toEqual([{ param: "age", n: 1, h: expect.stringMatching(/^[0-9a-f]{64}$/), data: { param: "age", n: 1, v: [{ t: "x" }] } }]);
        expect(result.columns.map((c) => c.type)).toEqual(["text", "numeric", "text", "jsonb"]);
        expect(otherRunId).not.toBe(runId);
    });

    test("statement timeout", async () => {
        const rel = buildRunRelations(runId, ["parameters"], []);
        // A large cross join with a regular expression keeps the server busy.
        const sql = await prepareQuery(`SELECT count(*) FROM parameters a, parameters b, parameters c, parameters d, parameters e, parameters f, parameters g, parameters h, parameters i, parameters j, parameters k, parameters l, parameters m, parameters n, parameters o, parameters p, parameters q, parameters r, parameters s, parameters t, parameters u, parameters v, parameters w, parameters x, parameters y, parameters z`, rel);
        await expect(executeReadOnly(prisma, sql, { timeoutMs: 200 })).rejects.toThrow(/statement timeout|canceling statement/);
    }, 20_000);

    test("derived relations round-trip typed columns", async () => {
        const run = (await prisma.sweepRun.findUniqueOrThrow({ where: { id: runId } }));
        await prisma.sweepDerived.createMany({
            data: [{ runId: run.id, name: "resolved", rowNo: 0, data: { param: "age", n: 2, ok: true, v: [1] } }],
        });
        const rel = buildRunRelations(runId, ["parameters"], [{
            name: "resolved",
            columns: [{ name: "param", type: "text" }, { name: "n", type: "numeric" }, { name: "ok", type: "boolean" }, { name: "v", type: "jsonb" }],
        }]);
        const sql = await prepareQuery(`SELECT param, n + 1 AS n1, ok, v FROM resolved`, rel);
        const result = await executeReadOnly(prisma, sql, { timeoutMs: 5000 });
        expect(result.rows).toEqual([{ param: "age", n1: 3, ok: true, v: [1] }]);
    });
});
