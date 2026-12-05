import { sweepPlanSchema } from "@sourcebot/shared";
import { existsSync, readFileSync, rmSync } from "fs";
import path from "path";
import { afterAll, describe, expect, test } from "vitest";
import { listTree, readBlobs, resolveCommit } from "./git.js";
import { exportRepoSnapshot, safeJoin } from "./snapshot.js";
import { createTestRepo } from "./testUtils.js";

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

const plan = sweepPlanSchema.parse({
    title: "t",
    scope: {
        include: ["**/validate-*.xml", "**/*.bin", "**/link.xml", "**/sub-validate-x.xml", "**/validate-big.xml"],
        exclude: ["**/test/**"],
        contentSignature: ["<parameter\\b"],
        knownExclusions: [{ glob: "**/test/**", desc: "tests" }],
    },
    stages: [{ name: "parameters", extractor: { type: "xpath", select: "//parameter", fields: { param: "@name" } } }],
    comparison: { description: "d", sql: "select 1" },
});

describe("exportRepoSnapshot", () => {
    const { repoPath, commit, root } = createTestRepo({
        "a/validate-user.xml": `<rules>\n  <parameter name="age"/>\n</rules>\n`,
        "b/validate-empty.xml": `<rules/>\n`,
        "src/test/validate-x.xml": `<parameter name="t"/>`,
        "conf/param-rules.xml": `<parameter name="hidden"/>`,
        "data.bin": Buffer.from([0x3c, 0x00, 0x01]),
        "lfs/validate-lfs.xml": "version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 10\n",
        "link.xml": { symlink: "a/validate-user.xml" },
        "sub-validate-x.xml": { submodule: "0123456789012345678901234567890123456789" },
        "validate-big.xml": "<parameter name=\"big\"/>" + " ".repeat(2000),
        "文档/validate-中文.xml": `<parameter name="zh"/>`,
    });
    roots.push(root);

    test("classifies files and runs the scope check", async () => {
        const dest = path.join(root, "snapshot");
        const snapshot = await exportRepoSnapshot({ repoPath, commit, plan, destDir: dest, maxFileBytes: 1000 });

        const byPath = Object.fromEntries(snapshot.files.map((f) => [f.path, f.systemSkip ?? "ok"]));
        expect(byPath).toEqual({
            "a/validate-user.xml": "ok",
            "b/validate-empty.xml": "ok",
            "data.bin": "binary",
            "lfs/validate-lfs.xml": "lfs_pointer",
            "link.xml": "symlink",
            "sub-validate-x.xml": "submodule",
            "validate-big.xml": "too_large",
            "文档/validate-中文.xml": "ok",
        });
        expect(snapshot.filesTotal).toBe(10);

        expect(readFileSync(path.join(dest, "a/validate-user.xml"), "utf8")).toContain('name="age"');
        expect(existsSync(path.join(dest, "文档/validate-中文.xml"))).toBe(true);
        expect(existsSync(path.join(dest, "data.bin"))).toBe(false);

        expect(snapshot.candidates).toEqual([
            { path: "b/validate-empty.xml", inScope: true },
            { path: "conf/param-rules.xml", inScope: false, explainedBy: undefined },
            { path: "src/test/validate-x.xml", inScope: false, explainedBy: "**/test/**" },
        ]);
    });

    test("resolveCommit", async () => {
        expect(await resolveCommit(repoPath, "HEAD")).toBe(commit);
        expect(await resolveCommit(repoPath, "main")).toBe(commit);
        expect(await resolveCommit(repoPath, "nope")).toBeNull();
    });

    test("readBlobs returns contents in order", async () => {
        const entries = (await listTree(repoPath, commit)).filter((e) => e.type === "blob" && e.mode !== "120000");
        const seen: string[] = [];
        await readBlobs(repoPath, entries.map((e) => e.oid), (oid, content) => {
            seen.push(oid);
            expect(content.length).toBe(entries.find((e) => e.oid === oid)!.size);
        });
        expect(seen).toEqual(entries.map((e) => e.oid));
    });
});

describe("safeJoin", () => {
    test("refuses escaping paths", () => {
        expect(() => safeJoin("/tmp/x", "../y")).toThrow();
        expect(safeJoin("/tmp/x", "a/b")).toBe("/tmp/x/a/b");
    });
});
