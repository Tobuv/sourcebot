import { canonicalJson, FileErrorReason, SweepStage } from "@sourcebot/shared";
import { Ajv, ValidateFunction } from "ajv";
import { countJsonPath, extractJsonPath } from "./jsonpath.js";
import { countRegex, extractRegex } from "./regex.js";
import { ExtractedRecord, LineIndex, ParseError } from "./types.js";
import { countXPath, extractXPath } from "./xpath.js";

export { ParseError } from "./types.js";
export type { ExtractedRecord } from "./types.js";

const MAX_RAW_CHARS = 4096;

export type RecordWithRaw = ExtractedRecord & { raw: string };

/** The outcome of one file in one stage. The executor, not the extractor, decides it. */
export type FileResult =
    | { status: "PROCESSED"; records: RecordWithRaw[]; expectedCount: number | null }
    | { status: "SKIPPED"; reason: string; message?: string; expectedCount: number | null }
    | {
        status: "ERROR";
        reason: FileErrorReason;
        message: string;
        expectedCount?: number | null;
        /** Records are kept for `count_mismatch` so the user can see what was extracted. */
        records?: RecordWithRaw[];
    };

export type ExtractFileInput = {
    stage: SweepStage;
    allowedSkipReasons: string[];
    path: string;
    content: Uint8Array;
};

const ajv = new Ajv({ allErrors: false, strict: false });
const validators = new Map<string, ValidateFunction>();

export const getRecordValidator = (schema: Record<string, unknown>): ValidateFunction => {
    const key = canonicalJson(schema);
    let validate = validators.get(key);
    if (!validate) {
        validate = ajv.compile(schema);
        validators.set(key, validate);
    }
    return validate;
};

const decoder = new TextDecoder("utf-8", { fatal: true });

export const decodeText = (content: Uint8Array): string => {
    const text = decoder.decode(content);
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
};

const runExtractor = (text: string, path: string, stage: SweepStage): ExtractedRecord[] => {
    const extractor = stage.extractor;
    switch (extractor.type) {
        case "xpath":
            return extractXPath(text, extractor);
        case "jsonpath":
            return extractJsonPath(text, path, extractor);
        case "regex":
            return extractRegex(text, extractor);
    }
};

const computeExpectedCount = (text: string, path: string, stage: SweepStage): number | null => {
    const expected = stage.expectedCount;
    if (!expected) {
        return null;
    }
    if ("regex" in expected) {
        return countRegex(text, expected.regex, expected.flags);
    }
    if ("xpath" in expected) {
        return countXPath(text, expected);
    }
    const format = stage.extractor.type === "jsonpath" ? stage.extractor.format : "auto";
    return countJsonPath(text, path, format, expected);
};

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 2000);

/**
 * Processes one file with a declarative extractor and decides its status:
 * layer 2 (file status) and layer 3 (expected count) of the coverage check.
 */
export const extractFile = ({ stage, allowedSkipReasons, path, content }: ExtractFileInput): FileResult => {
    let text: string;
    try {
        text = decodeText(content);
    } catch {
        return { status: "ERROR", reason: "decode", message: "The file is not valid UTF-8 text." };
    }

    // Layer 3: computed independently of the extractor.
    let expectedCount: number | null;
    try {
        expectedCount = computeExpectedCount(text, path, stage);
    } catch (error) {
        return {
            status: "ERROR",
            reason: error instanceof ParseError ? "parse_error" : "extract_error",
            message: `expectedCount: ${errorMessage(error)}`,
        };
    }

    let extracted: ExtractedRecord[];
    try {
        extracted = runExtractor(text, path, stage);
    } catch (error) {
        return {
            status: "ERROR",
            reason: error instanceof ParseError ? "parse_error" : "extract_error",
            message: errorMessage(error),
            expectedCount,
        };
    }

    if (stage.recordSchema) {
        const validate = getRecordValidator(stage.recordSchema);
        for (const [i, record] of extracted.entries()) {
            if (!validate(record.data)) {
                const first = validate.errors?.[0];
                return {
                    status: "ERROR",
                    reason: "invalid_record",
                    message: `Record ${i + 1} (line ${record.lineStart}) ${first?.instancePath || "/"} ${first?.message ?? "is invalid"}`,
                    expectedCount,
                };
            }
        }
    }

    const lines = new LineIndex(text);
    const records: RecordWithRaw[] = extracted.map((record) => {
        const raw = lines.slice(record.lineStart, record.lineEnd);
        return { ...record, raw: raw.length > MAX_RAW_CHARS ? `${raw.slice(0, MAX_RAW_CHARS)}…` : raw };
    });

    if (expectedCount !== null && expectedCount !== records.length) {
        return {
            status: "ERROR",
            reason: "count_mismatch",
            message: `Expected ${expectedCount} records, extracted ${records.length}.`,
            expectedCount,
            records,
        };
    }

    if (records.length === 0 && stage.extractor.skipIfEmpty) {
        const reason = stage.extractor.skipIfEmpty;
        if (!allowedSkipReasons.includes(reason)) {
            return { status: "ERROR", reason: "invalid_skip", message: `Skip reason "${reason}" is not allowed by the plan.`, expectedCount };
        }
        return { status: "SKIPPED", reason, expectedCount };
    }

    return { status: "PROCESSED", records, expectedCount };
};
