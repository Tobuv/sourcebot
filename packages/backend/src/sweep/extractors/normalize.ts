import { canonicalJson, NormalizeOp } from "@sourcebot/shared";

const NUMBER_PATTERN = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

const compareCanonical = (a: unknown, b: unknown) => {
    const ca = canonicalJson(a);
    const cb = canonicalJson(b);
    return ca < cb ? -1 : ca > cb ? 1 : 0;
};

/** Applies normalization operations recursively to a JSON value. */
export const normalizeValue = (value: unknown, ops: readonly NormalizeOp[] | undefined): unknown => {
    if (!ops || ops.length === 0) {
        return value;
    }
    const has = (op: NormalizeOp) => ops.includes(op);

    const visit = (v: unknown): unknown => {
        if (typeof v === "string") {
            let s = v;
            if (has("trim")) {
                s = s.trim().replace(/\s+/g, " ");
            }
            if (has("lowercaseValues")) {
                s = s.toLowerCase();
            }
            if (has("toNumber") && NUMBER_PATTERN.test(s.trim())) {
                const n = Number(s.trim());
                if (Number.isFinite(n)) {
                    return n;
                }
            }
            return s;
        }
        if (Array.isArray(v)) {
            const items = v.map(visit);
            return has("sortArrays") ? [...items].sort(compareCanonical) : items;
        }
        if (v !== null && typeof v === "object") {
            const out: Record<string, unknown> = {};
            for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
                out[has("lowercaseKeys") ? k.toLowerCase() : k] = visit(child);
            }
            return out;
        }
        return v;
    };

    return visit(value);
};

/** Sorts a list of objects by one of their fields (then by canonical JSON for stability). */
export const sortByField = (items: unknown[], field: string | undefined): unknown[] => {
    if (!field) {
        return items;
    }
    const key = (item: unknown) => {
        if (item !== null && typeof item === "object" && !Array.isArray(item)) {
            const v = (item as Record<string, unknown>)[field];
            return v === undefined ? "" : canonicalJson(v);
        }
        return "";
    };
    return [...items].sort((a, b) => {
        const ka = key(a);
        const kb = key(b);
        if (ka !== kb) {
            return ka < kb ? -1 : 1;
        }
        return compareCanonical(a, b);
    });
};
