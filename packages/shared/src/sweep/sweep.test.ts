import { describe, expect, test } from "vitest";
import { canonicalHash, canonicalJson } from "./canonical.js";
import { createGlobMatcher, createScopeMatcher, findMatchingGlob } from "./glob.js";
import { sweepPlanSchema } from "./plan.js";

describe("canonicalJson", () => {
    test("sorts keys and removes whitespace", () => {
        expect(canonicalJson({ b: 1, a: [true, null, "x"], c: { z: 1, y: 2 } }))
            .toBe('{"a":[true,null,"x"],"b":1,"c":{"y":2,"z":1}}');
    });

    test("RFC 8785 number serialization", () => {
        expect(canonicalJson([1e21, 1.0, -0, 0.1, 1e-7])).toBe("[1e+21,1,0,0.1,1e-7]");
    });

    test("omits undefined members", () => {
        expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
    });

    test("rejects non-finite numbers", () => {
        expect(() => canonicalJson(NaN)).toThrow();
    });

    test("hash is independent of key order", () => {
        expect(canonicalHash({ a: 1, b: 2 })).toBe(canonicalHash({ b: 2, a: 1 }));
        expect(canonicalHash({ a: 1 })).not.toBe(canonicalHash({ a: "1" }));
    });
});

describe("glob", () => {
    test("** matches root and nested files", () => {
        const m = createGlobMatcher(["**/validate-*.xml"]);
        expect(m("validate-a.xml")).toBe(true);
        expect(m("src/main/resources/validate-a.xml")).toBe(true);
        expect(m("src/validate-a.json")).toBe(false);
    });

    test("multiple patterns match files at the root", () => {
        const m = createGlobMatcher(["**/validate-*.xml", "**/*.bin"]);
        expect(m("data.bin")).toBe(true);
        expect(m("validate-a.xml")).toBe(true);
    });

    test("dot directories match", () => {
        expect(createGlobMatcher(["**/*.yml"])(".github/workflows/ci.yml")).toBe(true);
    });

    test("patterns with braces", () => {
        const m = createGlobMatcher(["**/*.{yml,yaml}", "pom.xml"]);
        expect(m("a/b.yaml")).toBe(true);
        expect(m("pom.xml")).toBe(true);
        expect(m("a/pom.xml")).toBe(false);
    });

    test("scope matcher applies excludes", () => {
        const m = createScopeMatcher(["**/*.xml"], ["**/test/**"]);
        expect(m("src/main/a.xml")).toBe(true);
        expect(m("src/test/a.xml")).toBe(false);
    });

    test("findMatchingGlob", () => {
        expect(findMatchingGlob(["**/test/**", "docs/**"], "docs/a.xml")).toBe("docs/**");
        expect(findMatchingGlob(["**/test/**"], "src/a.xml")).toBeUndefined();
    });
});

const basePlan = {
    title: "t",
    scope: { include: ["**/*.xml"], contentSignature: ["<parameter\\b"] },
    stages: [{
        name: "parameters",
        extractor: { type: "xpath", select: "//parameter", fields: { param: "@name" } },
    }],
    comparison: { description: "d", sql: "select 1" },
};

describe("sweepPlanSchema", () => {
    test("accepts a minimal plan and applies defaults", () => {
        const plan = sweepPlanSchema.parse(basePlan);
        expect(plan.scope.exclude).toEqual([]);
        expect(plan.scope.ref).toBeNull();
        expect(plan.derive).toEqual([]);
    });

    test("rejects skipIfEmpty reasons that are not allowed", () => {
        const result = sweepPlanSchema.safeParse({
            ...basePlan,
            stages: [{ ...basePlan.stages[0], extractor: { ...basePlan.stages[0].extractor, skipIfEmpty: "no_params" } }],
        });
        expect(result.success).toBe(false);
    });

    test("rejects duplicate and reserved names", () => {
        expect(sweepPlanSchema.safeParse({ ...basePlan, derive: [{ name: "parameters", sql: "select 1" }] }).success).toBe(false);
        expect(sweepPlanSchema.safeParse({ ...basePlan, derive: [{ name: "records", sql: "select 1" }] }).success).toBe(false);
    });

    test("rejects invalid regular expressions", () => {
        expect(sweepPlanSchema.safeParse({ ...basePlan, scope: { ...basePlan.scope, contentSignature: ["(unclosed"] } }).success).toBe(false);
    });

    test("accepts nested xpath fields", () => {
        const result = sweepPlanSchema.safeParse({
            ...basePlan,
            stages: [{
                name: "parameters",
                extractor: {
                    type: "xpath",
                    select: "//parameter",
                    fields: {
                        param: "@name",
                        validators: { select: "validator", fields: { type: "@type", attrs: "@*" }, normalize: ["lowercaseKeys"], sortBy: "type" },
                    },
                },
            }],
        });
        expect(result.success).toBe(true);
    });
});
