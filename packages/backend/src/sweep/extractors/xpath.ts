import { DOMParser } from "@xmldom/xmldom";
import { ExpectedCount, XPathExtractor } from "@sourcebot/shared";
import xpath from "xpath";
import { normalizeValue, sortByField } from "./normalize.js";
import { ExtractedRecord, LineIndex, ParseError } from "./types.js";

type XPathFieldSpec = XPathExtractor["fields"][string];

// Minimal DOM shapes used here (xmldom nodes).
type DomNode = {
    nodeType: number;
    nodeName: string;
    nodeValue: string | null;
    textContent: string | null;
    lineNumber?: number;
    columnNumber?: number;
    tagName?: string;
    name?: string;
    value?: string;
};

const ELEMENT_NODE = 1;
const ATTRIBUTE_NODE = 2;

export type ParsedXml = {
    doc: unknown;
    namespaces: Record<string, string>;
    lines: LineIndex;
    text: string;
};

/**
 * Parses an XML document. The default namespace (`xmlns="..."`) is ignored so that
 * `//parameter` matches without a prefix. Prefixed namespaces declared anywhere in the
 * file can be used in expressions with the same prefix.
 */
export const parseXml = (text: string): ParsedXml => {
    // Blank out default namespace declarations, keeping offsets (and therefore lines) intact.
    const withoutDefaultNs = text.replace(/\sxmlns\s*=\s*("[^"]*"|'[^']*')/g, (m) => " ".repeat(m.length));
    const namespaces: Record<string, string> = {};
    for (const m of text.matchAll(/\sxmlns:([A-Za-z_][\w.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
        namespaces[m[1]] ??= m[3] ?? m[4];
    }

    const errors: string[] = [];
    let doc: unknown;
    try {
        doc = new DOMParser({
            onError: (level: string, message: string) => {
                if (level !== "warning") {
                    errors.push(message);
                }
            },
        }).parseFromString(withoutDefaultNs, "text/xml");
    } catch (error) {
        throw new ParseError(cleanXmlError(error instanceof Error ? error.message : String(error)));
    }
    if (errors.length > 0) {
        throw new ParseError(cleanXmlError(errors[0]));
    }
    return { doc, namespaces, lines: new LineIndex(text), text };
};

const cleanXmlError = (message: string) =>
    message.replace(/^Reporting \w+ "/, "").replace(/" caused Error:?$/, "").split("\n")[0].slice(0, 500);

const select = (expression: string, node: unknown, namespaces: Record<string, string>): unknown => {
    try {
        return xpath.parse(expression).select({ node: node as Node, namespaces, allowAnyNamespaceForNoPrefix: true });
    } catch (error) {
        throw new Error(`Invalid XPath "${expression}": ${error instanceof Error ? error.message : String(error)}`);
    }
};

const valueOfNode = (node: DomNode): string | null => {
    if (node.nodeType === ATTRIBUTE_NODE) {
        return node.value ?? node.nodeValue;
    }
    if (node.nodeType === ELEMENT_NODE) {
        return (node.textContent ?? "").trim();
    }
    return node.nodeValue ?? node.textContent;
};

const evalField = (spec: XPathFieldSpec, node: unknown, namespaces: Record<string, string>): unknown => {
    if (typeof spec === "string") {
        const result = select(spec, node, namespaces);
        if (Array.isArray(result)) {
            if (/@\*\s*$/.test(spec)) {
                const attrs: Record<string, string> = {};
                for (const attr of result as DomNode[]) {
                    attrs[attr.name ?? attr.nodeName] = attr.value ?? attr.nodeValue ?? "";
                }
                return attrs;
            }
            return result.length === 0 ? null : valueOfNode(result[0] as DomNode);
        }
        return result;
    }

    const nodes = select(spec.select, node, namespaces);
    if (!Array.isArray(nodes)) {
        throw new Error(`XPath "${spec.select}" must select nodes.`);
    }
    const items = (nodes as DomNode[]).map((child) =>
        spec.fields ? evalFields(spec.fields, child, namespaces) : valueOfNode(child),
    );
    return sortByField(normalizeValue(items, spec.normalize) as unknown[], spec.sortBy);
};

const evalFields = (fields: Record<string, XPathFieldSpec>, node: unknown, namespaces: Record<string, string>) => {
    const out: Record<string, unknown> = {};
    for (const [name, spec] of Object.entries(fields)) {
        out[name] = evalField(spec, node, namespaces);
    }
    return out;
};

/** Finds the line where an element ends by matching its tags from its start offset. */
const findEndLine = (node: DomNode, parsed: ParsedXml): number => {
    const startLine = node.lineNumber ?? 1;
    if (node.nodeType !== ELEMENT_NODE || !node.tagName) {
        return startLine;
    }
    const start = parsed.lines.offsetOf(startLine, node.columnNumber ?? 1);
    const name = node.tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const tagPattern = new RegExp(`<(/?)${name}(?=[\\s/>])(?:[^>"']|"[^"]*"|'[^']*')*?(/?)>`, "g");
    tagPattern.lastIndex = start;
    let depth = 0;
    let match: RegExpExecArray | null;
    while ((match = tagPattern.exec(parsed.text)) !== null) {
        const isClose = match[1] === "/";
        const isSelfClosing = match[2] === "/";
        if (isClose) {
            depth--;
        } else if (!isSelfClosing) {
            depth++;
        }
        if (depth <= 0) {
            return parsed.lines.lineOf(match.index + match[0].length - 1);
        }
    }
    return startLine;
};

export const extractXPath = (text: string, extractor: XPathExtractor): ExtractedRecord[] => {
    const parsed = parseXml(text);
    const nodes = select(extractor.select, parsed.doc, parsed.namespaces);
    if (!Array.isArray(nodes)) {
        throw new Error(`XPath "${extractor.select}" must select nodes.`);
    }
    return (nodes as DomNode[]).map((node) => {
        const lineStart = node.lineNumber ?? 1;
        return {
            lineStart,
            lineEnd: Math.max(lineStart, findEndLine(node, parsed)),
            data: normalizeValue(evalFields(extractor.fields, node, parsed.namespaces), extractor.normalize) as Record<string, unknown>,
        };
    });
};

export const countXPath = (text: string, expectedCount: Extract<ExpectedCount, { xpath: string }>): number => {
    const parsed = parseXml(text);
    const result = select(expectedCount.xpath, parsed.doc, parsed.namespaces);
    if (Array.isArray(result)) {
        return result.length;
    }
    if (typeof result === "number" && Number.isInteger(result)) {
        return result;
    }
    throw new Error(`expectedCount XPath "${expectedCount.xpath}" must return nodes or an integer.`);
};

/** Validates XPath expressions of an extractor without a document. */
export const validateXPathExpression = (expression: string): string | undefined => {
    try {
        xpath.parse(expression);
        return undefined;
    } catch (error) {
        return `Invalid XPath "${expression}": ${error instanceof Error ? error.message : String(error)}`;
    }
};
