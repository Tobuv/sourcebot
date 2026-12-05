import { ExpectedCount, JsonPathExtractor } from "@sourcebot/shared";
import { JSONPath } from "jsonpath-plus";
import { parse as parseToml } from "smol-toml";
import { isNode, parseAllDocuments, Document } from "yaml";
import { normalizeValue, sortByField } from "./normalize.js";
import { ExtractedRecord, LineIndex, ParseError } from "./types.js";

type JsonPathFieldSpec = JsonPathExtractor["fields"][string];
type Format = "json" | "yaml" | "toml";

type ParsedData = {
    value: unknown;
    /** Returns the line range of the value at a JSON pointer, if positions are known. */
    rangeOf: (pointer: string) => { lineStart: number; lineEnd: number } | undefined;
    lineCount: number;
};

export const detectFormat = (path: string, format: JsonPathExtractor["format"]): Format | "unknown" => {
    if (format !== "auto") {
        return format;
    }
    const lower = path.toLowerCase();
    if (/\.(json|jsonc|json5)$/.test(lower)) {
        return "json";
    }
    if (/\.(ya?ml)$/.test(lower)) {
        return "yaml";
    }
    if (lower.endsWith(".toml")) {
        return "toml";
    }
    return "unknown";
};

const decodePointer = (pointer: string): string[] =>
    pointer === "" ? [] : pointer.slice(1).split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));

const yamlRangeOf = (docs: Document.Parsed[], lines: LineIndex, multi: boolean) => (pointer: string) => {
    const segments = decodePointer(pointer);
    let docIndex = 0;
    if (multi) {
        docIndex = Number(segments.shift());
    }
    const doc = docs[docIndex];
    if (!doc) {
        return undefined;
    }
    const keys = segments.map((s) => (/^\d+$/.test(s) ? Number(s) : s));
    const node = keys.length === 0 ? doc.contents : doc.getIn(keys, true);
    if (!isNode(node) || !node.range) {
        return undefined;
    }
    const [start, end] = node.range;
    return { lineStart: lines.lineOf(start), lineEnd: lines.lineOf(Math.max(start, end - 1)) };
};

const parseYamlLike = (text: string, lines: LineIndex): ParsedData => {
    const docs = parseAllDocuments(text);
    if (!Array.isArray(docs)) {
        // An empty stream.
        return { value: null, rangeOf: () => undefined, lineCount: lines.lineCount };
    }
    for (const doc of docs) {
        if (doc.errors.length > 0) {
            throw new ParseError(doc.errors[0].message.split("\n")[0]);
        }
    }
    const multi = docs.length > 1;
    const value = multi ? docs.map((d) => d.toJS()) : docs[0]?.toJS() ?? null;
    return { value, rangeOf: yamlRangeOf(docs, lines, multi), lineCount: lines.lineCount };
};

export const parseData = (text: string, format: Format | "unknown"): ParsedData => {
    const lines = new LineIndex(text);
    if (format === "toml") {
        try {
            return { value: parseToml(text), rangeOf: () => undefined, lineCount: lines.lineCount };
        } catch (error) {
            throw new ParseError(error instanceof Error ? error.message.split("\n")[0] : String(error));
        }
    }
    if (format === "json" || format === "unknown") {
        let value: unknown;
        try {
            value = JSON.parse(text);
        } catch (error) {
            if (format === "json") {
                throw new ParseError(error instanceof Error ? error.message : String(error));
            }
            return parseYamlLike(text, lines);
        }
        // Positions come from the YAML parser (JSON is valid YAML in almost all cases).
        let rangeOf: ParsedData["rangeOf"] = () => undefined;
        try {
            const docs = parseAllDocuments(text);
            if (Array.isArray(docs) && docs.length === 1 && docs[0].errors.length === 0) {
                rangeOf = yamlRangeOf(docs, lines, false);
            }
        } catch {
            // Positions are best effort.
        }
        return { value, rangeOf, lineCount: lines.lineCount };
    }
    return parseYamlLike(text, lines);
};

const query = (path: string, json: unknown) => {
    try {
        return JSONPath({ path, json: json as object, resultType: "all", wrap: true, eval: "safe" }) as { value: unknown; pointer: string }[];
    } catch (error) {
        throw new Error(`Invalid JSONPath "${path}": ${error instanceof Error ? error.message : String(error)}`);
    }
};

const evalField = (spec: JsonPathFieldSpec, value: unknown): unknown => {
    if (typeof spec === "string") {
        if (value === null || typeof value !== "object") {
            return spec === "$" ? value : null;
        }
        const results = query(spec, value);
        return results.length === 0 ? null : results[0].value ?? null;
    }
    const results = value !== null && typeof value === "object" ? query(spec.select, value) : [];
    const items = results.map((r) => (spec.fields ? evalFields(spec.fields, r.value) : r.value));
    return sortByField(normalizeValue(items, spec.normalize) as unknown[], spec.sortBy);
};

const evalFields = (fields: Record<string, JsonPathFieldSpec>, value: unknown) => {
    const out: Record<string, unknown> = {};
    for (const [name, spec] of Object.entries(fields)) {
        out[name] = evalField(spec, value);
    }
    return out;
};

export const extractJsonPath = (text: string, path: string, extractor: JsonPathExtractor): ExtractedRecord[] => {
    const parsed = parseData(text, detectFormat(path, extractor.format));
    if (parsed.value === null || typeof parsed.value !== "object") {
        return [];
    }
    return query(extractor.select, parsed.value).map((result) => {
        const range = parsed.rangeOf(result.pointer) ?? { lineStart: 1, lineEnd: Math.max(1, parsed.lineCount) };
        return {
            ...range,
            data: normalizeValue(evalFields(extractor.fields, result.value), extractor.normalize) as Record<string, unknown>,
        };
    });
};

export const countJsonPath = (
    text: string,
    path: string,
    format: JsonPathExtractor["format"],
    expectedCount: Extract<ExpectedCount, { jsonpath: string }>,
): number => {
    const parsed = parseData(text, detectFormat(path, format));
    if (parsed.value === null || typeof parsed.value !== "object") {
        return 0;
    }
    return query(expectedCount.jsonpath, parsed.value).length;
};
