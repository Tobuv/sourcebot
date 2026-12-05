export type ExtractedRecord = {
    lineStart: number;
    lineEnd: number;
    data: Record<string, unknown>;
};

/** Thrown when a file cannot be parsed. Becomes a `parse_error`. */
export class ParseError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ParseError";
    }
}

/** Maps character offsets to 1-based line numbers. */
export class LineIndex {
    private starts: number[] = [0];

    constructor(private text: string) {
        for (let i = 0; i < text.length; i++) {
            if (text.charCodeAt(i) === 10) {
                this.starts.push(i + 1);
            }
        }
    }

    get lineCount() {
        // A trailing newline does not start a new line.
        return this.text.endsWith("\n") ? this.starts.length - 1 : this.starts.length;
    }

    /** 1-based line of `offset`. */
    lineOf(offset: number): number {
        let lo = 0;
        let hi = this.starts.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (this.starts[mid] <= offset) {
                lo = mid;
            } else {
                hi = mid - 1;
            }
        }
        return lo + 1;
    }

    /** Offset of a 1-based line and column. */
    offsetOf(line: number, column: number): number {
        return (this.starts[line - 1] ?? this.text.length) + Math.max(0, column - 1);
    }

    /** The text of lines `start..end` (inclusive). */
    slice(start: number, end: number): string {
        const from = this.starts[start - 1] ?? this.text.length;
        const to = this.starts[end] ?? this.text.length;
        return this.text.slice(from, to).replace(/\n$/, "");
    }
}
