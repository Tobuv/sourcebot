import { z } from "zod";

/**
 * Sweep plan (排查方案). A plan is submitted by the agent, confirmed by the user and
 * executed by the backend. Plans are immutable once stored; every change creates a
 * new version.
 *
 * @see design-docs/audit-mode-tech-design-v0.2.md §7
 */

const identifierSchema = z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,39}$/, "Must be lower_snake_case, start with a letter and be at most 40 characters long.");

const reasonCodeSchema = z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,39}$/, "Must be lower_snake_case, start with a letter and be at most 40 characters long.");

const globSchema = z.string().min(1).max(500);

/** Normalization operations applied (recursively) to an extracted value. */
export const normalizeOpSchema = z.enum([
    /** Lower-case every object key. */
    "lowercaseKeys",
    /** Lower-case every string value. */
    "lowercaseValues",
    /** Trim whitespace of every string value and collapse inner whitespace runs. */
    "trim",
    /** Convert strings that look like numbers (e.g. "10", "-1.5") into numbers. */
    "toNumber",
    /** Sort arrays by the canonical JSON of their elements. */
    "sortArrays",
]);
export type NormalizeOp = z.infer<typeof normalizeOpSchema>;

type XPathFieldInput =
    | string
    | {
        select: string;
        fields?: Record<string, XPathFieldInput>;
        normalize?: NormalizeOp[];
        sortBy?: string;
    };

/**
 * A field of an XPath extractor. Either:
 * - an XPath expression evaluated relative to the selected node. Attribute / text nodes
 *   return their value, elements return their trimmed text, an expression ending with
 *   `@*` returns an object of all attributes, numbers / booleans / strings are returned as is.
 * - a nested list: `select` returns nodes relative to the selected node, each turned into
 *   an object using `fields` (or their text when `fields` is omitted).
 */
export const xpathFieldSchema: z.ZodType<XPathFieldInput> = z.lazy(() => z.union([
    z.string().min(1).max(1000),
    z.object({
        select: z.string().min(1).max(1000),
        fields: z.record(identifierLikeKey, xpathFieldSchema).optional(),
        normalize: z.array(normalizeOpSchema).optional(),
        sortBy: z.string().optional(),
    }).strict(),
]));

type JsonPathFieldInput =
    | string
    | {
        select: string;
        fields?: Record<string, JsonPathFieldInput>;
        normalize?: NormalizeOp[];
        sortBy?: string;
    };

/**
 * A field of a JSONPath extractor. Either a JSONPath expression evaluated relative to the
 * selected value (returns the first match), or a nested list like `xpathFieldSchema`.
 */
export const jsonPathFieldSchema: z.ZodType<JsonPathFieldInput> = z.lazy(() => z.union([
    z.string().min(1).max(1000),
    z.object({
        select: z.string().min(1).max(1000),
        fields: z.record(identifierLikeKey, jsonPathFieldSchema).optional(),
        normalize: z.array(normalizeOpSchema).optional(),
        sortBy: z.string().optional(),
    }).strict(),
]));

// Field names may use camelCase (they become JSON keys of the record).
const identifierLikeKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, "Field names must be identifiers.");

export const xpathExtractorSchema = z.object({
    type: z.literal("xpath"),
    /** XPath selecting the nodes that become records, e.g. `//parameter`. */
    select: z.string().min(1).max(1000),
    fields: z.record(identifierLikeKey, xpathFieldSchema),
    /** Normalization applied to every record. */
    normalize: z.array(normalizeOpSchema).optional(),
    /** Skip reason used when `select` matches nothing. Must be listed in `allowedSkipReasons`. */
    skipIfEmpty: reasonCodeSchema.optional(),
}).strict();

export const jsonPathExtractorSchema = z.object({
    type: z.literal("jsonpath"),
    /** File format. `auto` uses the file extension. */
    format: z.enum(["auto", "json", "yaml", "toml"]).default("auto"),
    select: z.string().min(1).max(1000),
    fields: z.record(identifierLikeKey, jsonPathFieldSchema),
    normalize: z.array(normalizeOpSchema).optional(),
    skipIfEmpty: reasonCodeSchema.optional(),
}).strict();

export const regexExtractorSchema = z.object({
    type: z.literal("regex"),
    /** A JavaScript regular expression. Every match becomes a record. */
    pattern: z.string().min(1).max(2000),
    /** Additional flags. `g` is always set. */
    flags: z.string().regex(/^[imsu]*$/, "Only the i, m, s and u flags are allowed.").default(""),
    /** Maps record fields to named capture groups. Defaults to every named group. */
    fields: z.record(identifierLikeKey, z.string()).optional(),
    normalize: z.array(normalizeOpSchema).optional(),
    skipIfEmpty: reasonCodeSchema.optional(),
}).strict();

export const extractorSchema = z.discriminatedUnion("type", [
    xpathExtractorSchema,
    jsonPathExtractorSchema,
    regexExtractorSchema,
]);
export type Extractor = z.infer<typeof extractorSchema>;
export type XPathExtractor = z.infer<typeof xpathExtractorSchema>;
export type JsonPathExtractor = z.infer<typeof jsonPathExtractorSchema>;
export type RegexExtractor = z.infer<typeof regexExtractorSchema>;

/**
 * The number of records a file should produce, computed independently of the extractor.
 * A different count is reported as `count_mismatch`.
 */
export const expectedCountSchema = z.union([
    z.object({ regex: z.string().min(1).max(2000), flags: z.string().regex(/^[imsu]*$/).default("") }).strict(),
    z.object({ xpath: z.string().min(1).max(1000) }).strict(),
    z.object({ jsonpath: z.string().min(1).max(1000) }).strict(),
]);
export type ExpectedCount = z.infer<typeof expectedCountSchema>;

export const stageSchema = z.object({
    /** Also the name of the record set (see `sweep_records('<name>')` in SQL). */
    name: identifierSchema,
    description: z.string().max(2000).optional(),
    /** Files of the scope this stage processes. Defaults to every file in scope. */
    fileFilter: z.array(globSchema).max(50).optional(),
    extractor: extractorSchema,
    expectedCount: expectedCountSchema.optional(),
    /** JSON Schema every record's data must satisfy. */
    recordSchema: z.record(z.unknown()).optional(),
}).strict();
export type SweepStage = z.infer<typeof stageSchema>;

export const sqlStepSchema = z.object({
    name: identifierSchema,
    description: z.string().max(2000).optional(),
    sql: z.string().min(1).max(20_000),
}).strict();
export type SweepSqlStep = z.infer<typeof sqlStepSchema>;

export const sweepPlanSchema = z.object({
    title: z.string().min(1).max(200),
    /** The user's original question. */
    question: z.string().max(10_000).default(""),
    scope: z.object({
        /** Repository names. Empty means the repositories selected in the chat. */
        repos: z.array(z.string().min(1)).max(5000).default([]),
        /** A branch, tag or commit. Null / omitted uses the indexed default branch commit. */
        ref: z.string().min(1).max(250).nullable().default(null),
        include: z.array(globSchema).min(1).max(50),
        exclude: z.array(globSchema).max(50).default([]),
        /**
         * Regular expressions describing content every relevant file contains. Every file of
         * every repository is scanned, and files outside of the scope that match are reported.
         */
        contentSignature: z.array(z.string().min(1).max(500)).min(1).max(10),
        /** Globs explaining why matching files outside of the scope are excluded. */
        knownExclusions: z.array(z.object({
            glob: globSchema,
            desc: z.string().min(1).max(500),
        }).strict()).max(50).default([]),
    }).strict(),
    /** Plan parameters, available in SQL via `sweep_param('<name>')`. */
    params: z.record(identifierLikeKey, z.union([z.string(), z.number(), z.boolean()])).default({}),
    /** Reasons an extractor may skip a file for. Any other skip is an error. */
    allowedSkipReasons: z.array(z.object({
        code: reasonCodeSchema,
        desc: z.string().min(1).max(500),
    }).strict()).max(20).default([]),
    stages: z.array(stageSchema).min(1).max(10),
    /** Read-only SQL steps whose results are materialized and can be referenced by later steps. */
    derive: z.array(sqlStepSchema).max(10).default([]),
    comparison: z.object({
        description: z.string().min(1).max(2000),
        sql: z.string().min(1).max(20_000),
    }).strict(),
}).strict().superRefine((plan, ctx) => {
    const names = new Set<string>();
    for (const [i, stage] of plan.stages.entries()) {
        if (names.has(stage.name)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["stages", i, "name"], message: `Duplicate name "${stage.name}".` });
        }
        names.add(stage.name);
    }
    for (const [i, stage] of plan.stages.entries()) {
        if (RESERVED_RELATION_NAMES.has(stage.name)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["stages", i, "name"], message: `"${stage.name}" is reserved.` });
        }
    }
    for (const [i, step] of plan.derive.entries()) {
        if (names.has(step.name)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["derive", i, "name"], message: `Duplicate name "${step.name}". Stage and derive names share one namespace.` });
        }
        if (RESERVED_RELATION_NAMES.has(step.name)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["derive", i, "name"], message: `"${step.name}" is reserved.` });
        }
        names.add(step.name);
    }

    const allowedReasons = new Set(plan.allowedSkipReasons.map((r) => r.code));
    for (const [i, stage] of plan.stages.entries()) {
        const reason = stage.extractor.skipIfEmpty;
        if (reason && !allowedReasons.has(reason)) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["stages", i, "extractor", "skipIfEmpty"],
                message: `Skip reason "${reason}" is not listed in allowedSkipReasons.`,
            });
        }
    }

    for (const [i, signature] of plan.scope.contentSignature.entries()) {
        const error = getRegexError(signature, "");
        if (error) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["scope", "contentSignature", i], message: error });
        }
    }
    for (const [i, stage] of plan.stages.entries()) {
        if (stage.extractor.type === "regex") {
            const error = getRegexError(stage.extractor.pattern, stage.extractor.flags);
            if (error) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["stages", i, "extractor", "pattern"], message: error });
            }
        }
        if (stage.expectedCount && "regex" in stage.expectedCount) {
            const error = getRegexError(stage.expectedCount.regex, stage.expectedCount.flags);
            if (error) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["stages", i, "expectedCount", "regex"], message: error });
            }
        }
    }
});

export type SweepPlan = z.infer<typeof sweepPlanSchema>;
export type SweepPlanInput = z.input<typeof sweepPlanSchema>;

/** Relation names provided by the SQL environment. Derive steps cannot use them. */
export const RESERVED_RELATION_NAMES = new Set([
    "records",
    "raw_snippets",
    "comparison",
    "files",
    "repos",
    "scope_candidates",
    "coverage",
]);

const getRegexError = (pattern: string, flags: string): string | undefined => {
    try {
        new RegExp(pattern, flags);
        return undefined;
    } catch (error) {
        return `Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`;
    }
};
