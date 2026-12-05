import { CodeHostType, PrismaClient, SweepRunStatus } from "@sourcebot/db";
import { canonicalHash, sweepPlanSchema, SweepPlanInput, sweepRunStatsSchema } from "@sourcebot/shared";
import { rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { exportRunCsv, exportRunXlsx } from "./export.js";
import { ExtractorPool } from "./extractors/pool.js";
import { validatePlan } from "./planValidation.js";
import { executeRun, SCOPE_STAGE } from "./runner.js";
import { createTestRepo } from "./testUtils.js";

const DATABASE_URL = process.env.DATABASE_URL;

const COMMON_TEMPLATES = `<templates>
  <parameter-template name="positive">
    <validator type="range" min="0"/>
  </parameter-template>
</templates>
`;

const REPO_A = `<rules xmlns="http://example.com/rules">
  <parameter name="age" template="positive"/>
  <group>
    <parameter name="email">
      <validator type="regex" pattern="^.+@.+$"/>
    </parameter>
  </group>
</rules>
`;

const REPO_B = `<rules>
  <parameter name="age">
    <validator type="range" MIN="1"/>
  </parameter>
  <parameter name="email">
    <validator type="regex" pattern="^.+@.+$"/>
  </parameter>
  <parameter name="code" template="missing"/>
</rules>
`;

export const PARAM_PLAN: SweepPlanInput = {
    title: "Parameter validation consistency",
    question: "Are the validation rules of parameters with the same name consistent?",
    scope: {
        include: ["**/validate-*.xml"],
        exclude: ["**/test/**"],
        contentSignature: ["<parameter\\b", "<parameter-template\\b"],
        knownExclusions: [{ glob: "**/test/**", desc: "Test data" }],
    },
    params: { commonRepo: "common-config" },
    stages: [
        {
            name: "templates",
            extractor: {
                type: "xpath",
                select: "//parameter-template",
                fields: {
                    name: "@name",
                    validators: { select: "validator", fields: { attrs: "@*" }, normalize: ["lowercaseKeys", "toNumber"], sortBy: "attrs" },
                },
            },
            expectedCount: { regex: "<parameter-template\\b" },
        },
        {
            name: "parameters",
            extractor: {
                type: "xpath",
                select: "//parameter",
                fields: {
                    param: "@name",
                    templateRef: "@template",
                    validators: { select: "validator", fields: { attrs: "@*" }, normalize: ["lowercaseKeys", "toNumber"], sortBy: "attrs" },
                },
            },
            // @note: not `<parameter\\b`, which also matches `<parameter-template` (caught by the count check).
            expectedCount: { regex: "<parameter[\\s/>]" },
        },
    ],
    derive: [{
        name: "resolved",
        sql: `
            SELECT p.repo, p.path, p.line_start, p.data->>'param' AS param,
                   CASE WHEN p.data->>'templateRef' IS NULL THEN p.data->'validators'
                        ELSE COALESCE(lt.data->'validators', ct.data->'validators') END AS validators,
                   CASE WHEN p.data->>'templateRef' IS NOT NULL AND lt.id IS NULL AND ct.id IS NULL
                        THEN 'unresolved_template' END AS issue
            FROM parameters p
            LEFT JOIN templates lt ON lt.repo_id = p.repo_id AND lt.data->>'name' = p.data->>'templateRef'
            LEFT JOIN templates ct ON ct.repo = sweep_param('commonRepo') AND ct.data->>'name' = p.data->>'templateRef'`,
    }],
    comparison: {
        description: "Parameters whose normalized validators differ between repositories",
        sql: `
            SELECT param, count(DISTINCT sweep_hash(validators)) AS variants, count(DISTINCT repo) AS repos
            FROM resolved
            WHERE issue IS NULL
            GROUP BY param
            HAVING count(DISTINCT sweep_hash(validators)) > 1
            ORDER BY repos DESC, param`,
    },
};

describe.skipIf(!DATABASE_URL)("executeRun (database)", () => {
    // The describe body runs even when skipped, so only create the client when a database is configured.
    const prisma = DATABASE_URL ? new PrismaClient({ datasources: { db: { url: DATABASE_URL } } }) : (undefined as unknown as PrismaClient);
    const pool = new ExtractorPool(2, 5000);
    const roots: string[] = [];
    const dataDir = path.join(tmpdir(), `sweep-runner-test-${Date.now()}`);
    let orgId: number;
    let userId: string;
    let sweepId: string;
    let repoIds: number[];

    beforeAll(async () => {
        const repos = {
            "common-config": createTestRepo({ "validate-template-common.xml": COMMON_TEMPLATES }),
            "svc-a": createTestRepo({ "src/main/validate-user.xml": REPO_A, "src/test/validate-fixture.xml": `<parameter name="t"/>` }),
            "svc-b": createTestRepo({
                "validate-order.xml": REPO_B,
                "validate-broken.xml": `<rules><parameter name="x"></rules>`,
                "conf/param-rules.xml": `<parameter name="hidden"/>`,
            }),
        };
        roots.push(...Object.values(repos).map((r) => r.root));

        const org = await prisma.org.create({ data: { name: `sweep-runner-test-${Date.now()}` } });
        orgId = org.id;
        const user = await prisma.user.create({ data: { email: `sweep-runner-${Date.now()}@example.com` } });
        userId = user.id;

        repoIds = [];
        for (const [name, repo] of Object.entries(repos)) {
            const created = await prisma.repo.create({
                data: {
                    name, orgId, isFork: false, isArchived: false, metadata: {}, cloneUrl: `file://${repo.repoPath}`,
                    external_id: `${name}-${Date.now()}`, external_codeHostType: CodeHostType.genericGitHost,
                    external_codeHostUrl: "file://", indexedCommitHash: repo.commit,
                },
            });
            repoIds.push(created.id);
        }

        const plan = sweepPlanSchema.parse(PARAM_PLAN);
        const sweep = await prisma.sweep.create({
            data: {
                orgId, createdById: userId, title: plan.title,
                plans: { create: { version: 1, plan, planHash: canonicalHash(plan) } },
            },
        });
        sweepId = sweep.id;
    });

    afterAll(async () => {
        await pool.dispose();
        if (orgId) {
            await prisma.org.delete({ where: { id: orgId } });
        }
        if (userId) {
            await prisma.user.delete({ where: { id: userId } });
        }
        await prisma.$disconnect();
        roots.forEach((r) => rmSync(r, { recursive: true, force: true }));
        rmSync(dataDir, { recursive: true, force: true });
    });

    const createRun = async (confirmedPlanHash?: string) => {
        const version = await prisma.sweepPlanVersion.findFirstOrThrow({ where: { sweepId } });
        return prisma.sweepRun.create({
            data: {
                sweepId, planVersion: 1, confirmedPlanHash: confirmedPlanHash ?? version.planHash,
                confirmedById: userId, confirmedAt: new Date(), repoIds,
            },
        });
    };

    const run = (runId: string, retry = false) => executeRun({
        prisma, runId, pool, signal: new AbortController().signal, dataDir,
        concurrency: 2, maxFileBytes: 1024 * 1024, maxRecords: 10_000, queryTimeoutMs: 10_000,
        withRepoLock: (_id, fn) => fn(), retry,
    });

    test("the plan passes deep validation", async () => {
        expect(await validatePlan(PARAM_PLAN)).toMatchObject({ ok: true });
        const bad = await validatePlan({ ...PARAM_PLAN, comparison: { description: "x", sql: "SELECT * FROM \"User\"" } });
        expect(bad).toMatchObject({ ok: false });
    });

    test("runs the parameter consistency sweep end to end", async () => {
        const created = await createRun();
        const status = await run(created.id);
        const result = await prisma.sweepRun.findUniqueOrThrow({ where: { id: created.id }, include: { repos: true } });
        const stats = sweepRunStatsSchema.parse(result.stats);

        // Layer 2: the broken file is an error -> PARTIAL.
        expect(status).toBe(SweepRunStatus.PARTIAL);
        expect(stats.errorsByReason).toEqual({ parse_error: 2 }); // both stages
        expect(stats.repos).toBe(3);
        expect(stats.reposWithGaps).toBe(0);

        // Layer 1: conf/param-rules.xml is unexplained, the test fixture is explained.
        expect(stats.outOfScopeCandidates).toBe(2);
        expect(stats.unexplainedCandidates).toBe(1);
        const candidates = await prisma.sweepScopeCandidate.findMany({ where: { runId: created.id, inScope: false }, orderBy: { path: "asc" } });
        expect(candidates.map((c) => [c.path, c.explainedBy])).toEqual([
            ["conf/param-rules.xml", null],
            ["src/test/validate-fixture.xml", "**/test/**"],
        ]);

        // Layer 3: all counts match (the nested parameter is found by //parameter).
        expect(stats.countMismatch).toBe(0);
        expect(stats.recordsByStage).toEqual({ templates: 1, parameters: 5 });

        // Derive + comparison.
        expect(stats.derived.map((d) => [d.name, d.rows, d.error])).toEqual([
            ["resolved", 5, undefined],
            ["comparison", 1, undefined],
        ]);
        const comparison = await prisma.sweepDerived.findMany({ where: { runId: created.id, name: "comparison" } });
        expect(comparison.map((c) => c.data)).toEqual([{ param: "age", variants: 2, repos: 2 }]);
        const unresolved = await prisma.sweepDerived.findMany({ where: { runId: created.id, name: "resolved" } });
        expect(unresolved.filter((r) => (r.data as Record<string, unknown>).issue === "unresolved_template").length).toBe(1);

        // Records point at the right lines and commits.
        const email = await prisma.sweepRecord.findFirstOrThrow({ where: { runId: created.id, repoName: "svc-a", stage: "parameters", path: "src/main/validate-user.xml", lineStart: 4 } });
        expect(email.lineEnd).toBe(6);
        expect((email.data as Record<string, unknown>).param).toBe("email");
        expect(email.commit).toBe(result.repos.find((r) => r.repoName === "svc-a")!.commit);

        // Exports.
        const xlsx = await exportRunXlsx(prisma, created.id);
        expect(xlsx.subarray(0, 2).toString()).toBe("PK");
        const csv = await exportRunCsv(prisma, created.id, "comparison");
        expect(csv).toContain("param,variants,repos");
        expect(csv).toContain("age,2,2");
    });

    test("retry only re-processes repositories with errors", async () => {
        const created = await createRun();
        await run(created.id);
        const before = await prisma.sweepRecord.findMany({ where: { runId: created.id, repoName: "svc-a" }, select: { id: true } });
        await prisma.sweepRun.update({ where: { id: created.id }, data: { status: SweepRunStatus.QUEUED } });
        const status = await run(created.id, true);
        expect(status).toBe(SweepRunStatus.PARTIAL);
        const after = await prisma.sweepRecord.findMany({ where: { runId: created.id, repoName: "svc-a" }, select: { id: true } });
        expect(after).toEqual(before);
        const files = await prisma.sweepFile.count({ where: { runId: created.id, stage: { not: SCOPE_STAGE } } });
        expect(files).toBe(2 * 4); // 4 files in scope (no system skips), 2 stages
    });

    test("a run fails when the plan does not match the confirmed hash", async () => {
        const created = await createRun("not-the-hash");
        expect(await run(created.id)).toBe(SweepRunStatus.FAILED);
    });

    test("repositories the user cannot access are not processed", async () => {
        const otherOrg = await prisma.org.create({ data: { name: `sweep-other-${Date.now()}` } });
        try {
            await prisma.repo.update({ where: { id: repoIds[0] }, data: { orgId: otherOrg.id } });
            const created = await createRun();
            await run(created.id);
            const repo = await prisma.sweepRunRepo.findUniqueOrThrow({ where: { runId_repoId: { runId: created.id, repoId: repoIds[0] } } });
            expect(repo.gapReason).toBe("permission_revoked");
        } finally {
            await prisma.repo.update({ where: { id: repoIds[0] }, data: { orgId } });
            await prisma.org.delete({ where: { id: otherOrg.id } });
        }
    });
});
