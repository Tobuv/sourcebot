import { stageSchema, SweepStage } from "@sourcebot/shared";
import { afterAll, describe, expect, test } from "vitest";
import { extractFile } from "./index.js";
import { ExtractorPool } from "./pool.js";

const stage = (input: unknown): SweepStage => stageSchema.parse(input);
const enc = (s: string) => new TextEncoder().encode(s);

const VALIDATE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rules xmlns="http://example.com/rules">
  <parameter name="age" template="positive">
    <validator type="range" Max="150" min="0"/>
    <validator type="required"/>
  </parameter>
  <group>
    <parameter name="email">
      <validator type="regex" pattern="^.+@.+$"/>
    </parameter>
  </group>
  <parameter name="nick"/>
</rules>
`;

const parametersStage = stage({
    name: "parameters",
    extractor: {
        type: "xpath",
        select: "//parameter",
        fields: {
            param: "@name",
            templateRef: "@template",
            validators: {
                select: "validator",
                fields: { type: "@type", attrs: "@*" },
                normalize: ["lowercaseKeys", "toNumber"],
                sortBy: "type",
            },
        },
    },
    expectedCount: { regex: "<parameter\\b" },
});

describe("xpath extractor", () => {
    test("extracts records with lines, raw text and normalization", () => {
        const result = extractFile({ stage: parametersStage, allowedSkipReasons: [], path: "validate-a.xml", content: enc(VALIDATE_XML) });
        expect(result.status).toBe("PROCESSED");
        if (result.status !== "PROCESSED") {
            return;
        }
        expect(result.expectedCount).toBe(3);
        expect(result.records.map((r) => [r.data.param, r.lineStart, r.lineEnd])).toEqual([
            ["age", 3, 6],
            ["email", 8, 10],
            ["nick", 12, 12],
        ]);
        expect(result.records[0].data).toEqual({
            param: "age",
            templateRef: "positive",
            validators: [
                { type: "range", attrs: { type: "range", max: 150, min: 0 } },
                { type: "required", attrs: { type: "required" } },
            ],
        });
        expect(result.records[0].raw).toContain('<parameter name="age"');
        expect(result.records[0].raw).toContain("</parameter>");
        expect(result.records[2].data.templateRef).toBeNull();
    });

    test("count mismatch when the XPath misses nested elements", () => {
        const narrow = stage({ ...parametersStage, extractor: { ...parametersStage.extractor, select: "/rules/parameter" } });
        const result = extractFile({ stage: narrow, allowedSkipReasons: [], path: "a.xml", content: enc(VALIDATE_XML) });
        expect(result).toMatchObject({ status: "ERROR", reason: "count_mismatch", expectedCount: 3 });
        expect(result.status === "ERROR" && result.records?.length).toBe(2);
    });

    test("malformed XML is a parse error", () => {
        const result = extractFile({ stage: parametersStage, allowedSkipReasons: [], path: "a.xml", content: enc("<rules><parameter name='a'></rules>") });
        expect(result).toMatchObject({ status: "ERROR", reason: "parse_error" });
    });

    test("skipIfEmpty requires an allowed reason", () => {
        const s = stage({
            name: "parameters",
            extractor: { type: "xpath", select: "//parameter", fields: { param: "@name" }, skipIfEmpty: "no_parameters" },
        });
        const content = enc("<rules/>");
        expect(extractFile({ stage: s, allowedSkipReasons: ["no_parameters"], path: "a.xml", content }))
            .toMatchObject({ status: "SKIPPED", reason: "no_parameters" });
        expect(extractFile({ stage: s, allowedSkipReasons: [], path: "a.xml", content }))
            .toMatchObject({ status: "ERROR", reason: "invalid_skip" });
    });

    test("prefixed namespaces resolve", () => {
        const s = stage({ name: "beans", extractor: { type: "xpath", select: "//b:bean", fields: { id: "@id" } } });
        const xml = `<b:beans xmlns:b="urn:beans"><b:bean id="x"/></b:beans>`;
        const result = extractFile({ stage: s, allowedSkipReasons: [], path: "a.xml", content: enc(xml) });
        expect(result.status === "PROCESSED" && result.records[0].data).toEqual({ id: "x" });
    });

    test("record schema violations are errors", () => {
        const s = stage({
            ...parametersStage,
            expectedCount: undefined,
            recordSchema: { type: "object", required: ["templateRef"], properties: { templateRef: { type: "string" } } },
        });
        const result = extractFile({ stage: s, allowedSkipReasons: [], path: "a.xml", content: enc(VALIDATE_XML) });
        expect(result).toMatchObject({ status: "ERROR", reason: "invalid_record" });
    });

    test("invalid UTF-8 is a decode error", () => {
        const result = extractFile({ stage: parametersStage, allowedSkipReasons: [], path: "a.xml", content: new Uint8Array([0x3c, 0xff, 0xfe]) });
        expect(result).toMatchObject({ status: "ERROR", reason: "decode" });
    });
});

describe("jsonpath extractor", () => {
    const depsStage = stage({
        name: "deps",
        extractor: {
            type: "jsonpath",
            select: "$.dependencies[*]",
            fields: { name: "$.name", version: "$.version" },
        },
        expectedCount: { jsonpath: "$.dependencies[*]" },
    });

    test("json with line ranges", () => {
        const json = `{\n  "dependencies": [\n    { "name": "a", "version": "1.0" },\n    {\n      "name": "b",\n      "version": "2.0"\n    }\n  ]\n}\n`;
        const result = extractFile({ stage: depsStage, allowedSkipReasons: [], path: "deps.json", content: enc(json) });
        expect(result.status).toBe("PROCESSED");
        if (result.status === "PROCESSED") {
            expect(result.records.map((r) => [r.data.name, r.data.version, r.lineStart, r.lineEnd])).toEqual([
                ["a", "1.0", 3, 3],
                ["b", "2.0", 4, 7],
            ]);
        }
    });

    test("yaml with multiple documents", () => {
        const s = stage({
            name: "images",
            extractor: { type: "jsonpath", select: "$[*].spec.containers[*]", fields: { image: "$.image" } },
        });
        const yaml = `spec:\n  containers:\n    - image: a:1\n---\nspec:\n  containers:\n    - image: b:2\n`;
        const result = extractFile({ stage: s, allowedSkipReasons: [], path: "k8s.yaml", content: enc(yaml) });
        expect(result.status === "PROCESSED" && result.records.map((r) => [r.data.image, r.lineStart])).toEqual([
            ["a:1", 3],
            ["b:2", 7],
        ]);
    });

    test("toml", () => {
        const s = stage({ name: "pkg", extractor: { type: "jsonpath", select: "$.package", fields: { name: "$.name" } } });
        const result = extractFile({ stage: s, allowedSkipReasons: [], path: "Cargo.toml", content: enc(`[package]\nname = "x"\n`) });
        expect(result.status === "PROCESSED" && result.records[0].data).toEqual({ name: "x" });
    });

    test("filter expressions work without eval", () => {
        const s = stage({ name: "deps", extractor: { type: "jsonpath", select: "$.deps[?(@.scope=='test')]", fields: { n: "$.n" } } });
        const result = extractFile({ stage: s, allowedSkipReasons: [], path: "a.json", content: enc(`{"deps":[{"n":"a","scope":"test"},{"n":"b"}]}`) });
        expect(result.status === "PROCESSED" && result.records.map((r) => r.data.n)).toEqual(["a"]);
    });
});

describe("regex extractor", () => {
    test("named groups and lines", () => {
        const s = stage({
            name: "logs",
            extractor: { type: "regex", pattern: "log\\.info\\((?<arg>[^)]*)\\)" },
        });
        const result = extractFile({ stage: s, allowedSkipReasons: [], path: "a.java", content: enc("a\nlog.info(password)\nlog.info(x)\n") });
        expect(result.status === "PROCESSED" && result.records.map((r) => [r.data.arg, r.lineStart])).toEqual([
            ["password", 2],
            ["x", 3],
        ]);
    });
});

describe("ExtractorPool", () => {
    const pool = new ExtractorPool(1, 1500);
    afterAll(() => pool.dispose());

    test("runs extractions in a worker", async () => {
        const result = await pool.run({ stage: parametersStage, allowedSkipReasons: [], path: "a.xml", content: enc(VALIDATE_XML) });
        expect(result.status).toBe("PROCESSED");
    });

    test("times out catastrophic regular expressions and recovers", async () => {
        const s = stage({ name: "evil", extractor: { type: "regex", pattern: "^(a+)+$" } });
        const timedOut = await pool.run({ stage: s, allowedSkipReasons: [], path: "a.txt", content: enc("a".repeat(40) + "!") });
        expect(timedOut).toMatchObject({ status: "ERROR", reason: "timeout" });
        const after = await pool.run({ stage: parametersStage, allowedSkipReasons: [], path: "a.xml", content: enc(VALIDATE_XML) });
        expect(after.status).toBe("PROCESSED");
    }, 20_000);
});
