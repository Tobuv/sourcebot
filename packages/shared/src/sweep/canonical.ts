import { createHash } from "crypto";

/**
 * Serializes a JSON value following RFC 8785 (JSON Canonicalization Scheme):
 * object keys sorted by UTF-16 code units, no whitespace, ECMAScript number and string
 * serialization. `undefined` object members are omitted (like JSON.stringify).
 */
export const canonicalJson = (value: unknown): string => {
    if (value === null) {
        return "null";
    }
    switch (typeof value) {
        case "boolean":
            return value ? "true" : "false";
        case "number":
            if (!Number.isFinite(value)) {
                throw new Error("Cannot canonicalize a non-finite number.");
            }
            // ECMAScript number serialization, which RFC 8785 adopts. -0 serializes as 0.
            return JSON.stringify(value);
        case "string":
            return JSON.stringify(value);
        case "bigint":
            throw new Error("Cannot canonicalize a bigint.");
        case "object": {
            if (Array.isArray(value)) {
                return `[${value.map((item) => item === undefined ? "null" : canonicalJson(item)).join(",")}]`;
            }
            const entries = Object.entries(value as Record<string, unknown>)
                .filter(([, v]) => v !== undefined)
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
            return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
        }
        default:
            throw new Error(`Cannot canonicalize a value of type ${typeof value}.`);
    }
};

/** sha256 (hex) of the canonical JSON of `value`. */
export const canonicalHash = (value: unknown): string => {
    return createHash("sha256").update(canonicalJson(value)).digest("hex");
};
