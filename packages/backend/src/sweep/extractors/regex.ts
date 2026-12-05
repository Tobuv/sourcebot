import { RegexExtractor } from "@sourcebot/shared";
import { normalizeValue } from "./normalize.js";
import { ExtractedRecord, LineIndex } from "./types.js";

const flagsWithGlobal = (flags: string) => (flags.includes("g") ? flags : `${flags}g`);

function* matchAll(text: string, pattern: string, flags: string) {
    const re = new RegExp(pattern, flagsWithGlobal(flags));
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
        if (match[0].length === 0) {
            re.lastIndex++;
        }
        yield match;
    }
}

export const extractRegex = (text: string, extractor: RegexExtractor): ExtractedRecord[] => {
    const lines = new LineIndex(text);
    const records: ExtractedRecord[] = [];
    for (const match of matchAll(text, extractor.pattern, extractor.flags)) {
        const groups = match.groups ?? {};
        let data: Record<string, unknown>;
        if (extractor.fields) {
            data = {};
            for (const [field, group] of Object.entries(extractor.fields)) {
                data[field] = groups[group] ?? null;
            }
        } else if (Object.keys(groups).length > 0) {
            data = Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v ?? null]));
        } else {
            data = { match: match[0] };
        }
        const end = match.index + Math.max(0, match[0].length - 1);
        records.push({
            lineStart: lines.lineOf(match.index),
            lineEnd: lines.lineOf(end),
            data: normalizeValue(data, extractor.normalize) as Record<string, unknown>,
        });
    }
    return records;
};

export const countRegex = (text: string, pattern: string, flags: string): number => {
    let count = 0;
    for (const _ of matchAll(text, pattern, flags)) {
        count++;
    }
    return count;
};
