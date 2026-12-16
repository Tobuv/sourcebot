import type { ToolResult } from "@/features/tools/types";

type FileRead = {
    startLine: number;
    endLine: number;
    /** Whether the read reached the end of the file. */
    reachedEnd: boolean;
    toolCallId: string;
    result: ToolResult<unknown>;
};

/**
 * Tracks which tool results are still in an agent's context (i.e. have not been
 * compacted), so that repeated calls and re-reads of lines the model already
 * has can be answered with a short pointer instead of the full output again.
 *
 * Each agent (the main agent, each sub-agent) has its own message history and
 * therefore its own tracker.
 */
export class ContextTracker {
    private readonly compacted = new Set<string>();
    private readonly fileReads = new Map<string, FileRead[]>();
    private readonly results = new Map<string, string>();
    private readonly repeats = new Map<string, number>();

    /** Marks tool results whose output was removed from the context. */
    markCompacted(toolCallIds: Iterable<string>) {
        for (const id of toolCallIds) {
            this.compacted.add(id);
        }
    }

    isInContext(toolCallId: string) {
        return !this.compacted.has(toolCallId);
    }

    /** Records that the full result of a call (identified by its cache key) is in the context. */
    recordResult(cacheKey: string, toolCallId: string) {
        this.results.set(cacheKey, toolCallId);
    }

    /** Whether the full result of an identical earlier call is still in the context. */
    hasResultInContext(cacheKey: string) {
        const toolCallId = this.results.get(cacheKey);
        return toolCallId !== undefined && this.isInContext(toolCallId);
    }

    /**
     * Records that a call was made again after its result left the context,
     * and returns how often that happened for this call.
     */
    recordRepeat(cacheKey: string) {
        const count = (this.repeats.get(cacheKey) ?? 0) + 1;
        this.repeats.set(cacheKey, count);
        return count;
    }

    recordFileRead(fileKey: string, read: FileRead) {
        const reads = this.fileReads.get(fileKey) ?? [];
        reads.push(read);
        this.fileReads.set(fileKey, reads);
    }

    /**
     * Finds an earlier read of the file, still in the context, that covers the
     * requested lines. `endLine` undefined means "as far as the read goes".
     */
    findCoveringRead(fileKey: string, startLine: number, endLine: number) {
        return this.fileReads.get(fileKey)?.find((read) =>
            this.isInContext(read.toolCallId) &&
            read.startLine <= startLine &&
            (read.endLine >= endLine || read.reachedEnd));
    }
}

export const getFileReadKey = (repo: string, path: string, ref: string | undefined) =>
    `${repo}@${ref ?? 'HEAD'}:${path.replace(/^\/+/, '')}`;
