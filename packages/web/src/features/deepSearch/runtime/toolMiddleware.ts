import { createLogger } from "@sourcebot/shared";
import { tool } from "ai";
import { z } from "zod";
import type { ToolContext, ToolDefinition, ToolResult } from "@/features/tools/types";
import { MAX_LISTED_SCOPE_REPOS, MAX_TOOL_OUTPUT_CHARS } from "../constants";
import type { RunContext } from "./context";
import { getFileReadKey } from "./contextTracker";
import type { ReadFileMetadata } from "@/features/tools/readFile";
import { collectResultRepos } from "./resultRepos";

const logger = createLogger('deepsearch-tools');

/** Tools whose calls are recorded as searches in the ledger. */
const SEARCH_TOOLS = new Set([
    'grep',
    'glob',
    'search_commits',
    'list_commits',
    'find_symbol_references',
    'find_symbol_definitions',
    'list_repos',
    'list_tree',
    'get_diff',
    'read_conversation',
    'list_branches',
]);

const DEFAULT_TOOL_TIMEOUT_MS = 2 * 60 * 1000;

const describeQuery = (input: Record<string, unknown>) => {
    const value = input.pattern ?? input.query ?? input.symbol ?? input.path ?? input.base ?? input.conversation ?? input.containsCommit ?? '';
    return typeof value === 'string' ? value : JSON.stringify(value);
};

const getResultCount = (result: ToolResult<unknown>): number | undefined => {
    const metadata = (result.metadata ?? {}) as Record<string, unknown>;
    for (const key of ['resultCount', 'matchCount', 'totalCount', 'count']) {
        if (typeof metadata[key] === 'number') {
            return metadata[key] as number;
        }
    }
    return result.sources?.length;
};

/**
 * Truncates a tool output to `maxChars`, telling the model how to get the rest.
 */
export const truncateToolOutput = (output: string, maxChars = MAX_TOOL_OUTPUT_CHARS) => {
    if (output.length <= maxChars) {
        return output;
    }
    return `${output.slice(0, maxChars)}\n\n[Output truncated: ${output.length - maxChars} more characters. Narrow the request (e.g. a more specific pattern, a \`path\` or \`include\` filter, or a line range) to see the rest.]`;
};

/** From this many repeats of a call on, the model is told to stop repeating it. */
const REPEATED_CALL_WARNING_AFTER = 2;

/**
 * The note added to the result of a call made again after its result was
 * compacted. A model that keeps re-reading the same output is thrashing (what
 * it needs does not fit in its context) and must take notes instead.
 */
export const getRepeatedCallNote = (repeats: number) => repeats >= REPEATED_CALL_WARNING_AFTER
    ? `[You have now made this exact call ${repeats + 1} times: its result keeps being removed from your context because the context is full. Do not make it again. In your next message, write down briefly the facts you need from this result (file, lines, what they show), then continue from your notes, or answer with what you have.]`
    : '[Same call already made earlier in this run; returning the previous result.]';

/**
 * Returns an error message if the tool input targets a repository outside of
 * the run's scope, otherwise undefined.
 */
export const checkRepoScope = (input: Record<string, unknown>, scopeRepos: string[]): string | undefined => {
    if (scopeRepos.length === 0) {
        return undefined;
    }
    const repos = [input.repo, ...(Array.isArray(input.repos) ? input.repos : [])]
        .filter((repo): repo is string => typeof repo === 'string' && repo.length > 0);

    const outOfScope = repos.filter((repo) => !scopeRepos.includes(repo));
    if (outOfScope.length === 0) {
        return undefined;
    }
    const allowed = scopeRepos.length <= MAX_LISTED_SCOPE_REPOS
        ? `Only these repositories can be used: ${scopeRepos.join(', ')}.`
        : `Only the ${scopeRepos.length} repositories in scope can be used; call \`list_repos\` to see their exact names.`;
    return `Repository ${outOfScope.map((repo) => `"${repo}"`).join(', ')} is outside of the search scope of this conversation. ${allowed}`;
};

const withTimeout = async <T>(promise: Promise<T>, timeoutMs: number, signal: AbortSignal): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
            }),
            new Promise<never>((_, reject) => {
                if (signal.aborted) {
                    reject(new Error('Canceled'));
                    return;
                }
                onAbort = () => reject(new Error('Canceled'));
                signal.addEventListener('abort', onAbort, { once: true });
            }),
        ]);
    } finally {
        clearTimeout(timer);
        if (onAbort) {
            signal.removeEventListener('abort', onAbort);
        }
    }
};

/** `toolCallId` is set when the agent made the call (not e.g. the analysis sandbox). */
type ExecuteFn<TInput> = (input: TInput, options?: { toolCallId?: string }) => Promise<ToolResult<unknown>>;

const READ_FILE_TOOL_NAME = 'read_file';
/** The most lines read_file returns per call (see `features/tools/readFile.ts`). */
const READ_FILES_MAX_LINES = 500;

const isReadFileMetadata = (metadata: unknown): metadata is ReadFileMetadata =>
    typeof metadata === 'object' && metadata !== null &&
    typeof (metadata as ReadFileMetadata).startLine === 'number' &&
    typeof (metadata as ReadFileMetadata).endLine === 'number';

/** The lines a read_file call asks for; the end is capped by the tool's line limit. */
const getRequestedLines = (input: Record<string, unknown>) => {
    const startLine = typeof input.offset === 'number' ? input.offset : 1;
    const limit = typeof input.limit === 'number' ? Math.min(input.limit, READ_FILES_MAX_LINES) : READ_FILES_MAX_LINES;
    return { startLine, endLine: startLine + limit - 1 };
};

const getReadFileKey = (input: Record<string, unknown>) =>
    typeof input.repo === 'string' && typeof input.path === 'string'
        ? getFileReadKey(input.repo, input.path, typeof input.ref === 'string' ? input.ref : undefined)
        : undefined;

export const ALREADY_IN_CONTEXT_PREFIX = '[Already in your context]';

/**
 * Wraps a tool execution with the Deep Search middleware:
 * scope check → de-duplication → timeout / cancellation → output truncation →
 * errors as text → source ledger.
 */
export const withToolMiddleware = <TInput extends Record<string, unknown>>(
    name: string,
    execute: ExecuteFn<TInput>,
    ctx: RunContext,
    options: { timeoutMs?: number, cacheable?: boolean } = {},
): ExecuteFn<TInput> => {
    const { timeoutMs = DEFAULT_TOOL_TIMEOUT_MS, cacheable = true } = options;

    const recordFileRead = (input: TInput, result: ToolResult<unknown>, toolCallId: string) => {
        const fileKey = getReadFileKey(input);
        if (fileKey && isReadFileMetadata(result.metadata)) {
            ctx.contextTracker.recordFileRead(fileKey, {
                startLine: result.metadata.startLine,
                endLine: result.metadata.endLine,
                reachedEnd: !result.metadata.isTruncated,
                toolCallId,
                result,
            });
        }
    };

    return async (input, { toolCallId } = {}) => {
        const scopeError = checkRepoScope(input, ctx.scopeRepos);
        if (scopeError) {
            return { output: scopeError, metadata: { error: true, errorMessage: scopeError } };
        }

        const cacheKey = `${name}:${JSON.stringify(input)}`;
        if (cacheable) {
            const cached = ctx.toolCache.get(cacheKey);
            if (cached) {
                // Don't send the same output again while the model still has it.
                if (toolCallId && ctx.contextTracker.hasResultInContext(cacheKey)) {
                    return {
                        ...cached,
                        output: `${ALREADY_IN_CONTEXT_PREFIX} The same call was already made earlier in this run and its full result is above. Use it instead of repeating the call.`,
                    };
                }
                if (toolCallId) {
                    ctx.contextTracker.recordResult(cacheKey, toolCallId);
                    if (name === READ_FILE_TOOL_NAME) {
                        recordFileRead(input, cached, toolCallId);
                    }
                }
                return {
                    ...cached,
                    output: `${getRepeatedCallNote(ctx.contextTracker.recordRepeat(cacheKey))}\n${cached.output}`,
                };
            }
        }

        // Lines the model read earlier and still has don't need to be sent again.
        const fileKey = name === READ_FILE_TOOL_NAME ? getReadFileKey(input) : undefined;
        if (toolCallId && fileKey) {
            const { startLine, endLine } = getRequestedLines(input);
            const covering = ctx.contextTracker.findCoveringRead(fileKey, startLine, endLine);
            if (covering) {
                const lastLine = covering.reachedEnd ? Math.min(endLine, covering.endLine) : endLine;
                return {
                    ...covering.result,
                    output: `${ALREADY_IN_CONTEXT_PREFIX} Lines ${startLine}-${lastLine} of ${input.path} were already read earlier in this run (lines ${covering.startLine}-${covering.endLine}${covering.reachedEnd ? ', end of file' : ''}) and are still above. Use that output instead of reading them again.`,
                };
            }
        }

        try {
            const result = await withTimeout(execute(input), timeoutMs, ctx.abortSignal);
            const output = truncateToolOutput(result.output);
            const finalResult = { ...result, output };

            result.sources?.forEach((source) => ctx.ledger.addSource(source));
            if (SEARCH_TOOLS.has(name)) {
                ctx.ledger.addSearch({
                    tool: name,
                    query: describeQuery(input),
                    repo: typeof input.repo === 'string' ? input.repo : undefined,
                    resultCount: getResultCount(result),
                    resultRepos: collectResultRepos(result.metadata),
                });
            }

            if (cacheable) {
                ctx.toolCache.set(cacheKey, finalResult);
            }
            if (toolCallId) {
                ctx.contextTracker.recordResult(cacheKey, toolCallId);
                if (name === READ_FILE_TOOL_NAME) {
                    recordFileRead(input, finalResult, toolCallId);
                }
            }
            return finalResult;
        } catch (error) {
            if (ctx.abortSignal.aborted) {
                throw error;
            }
            const message = error instanceof Error ? error.message : String(error);
            logger.warn(`Tool ${name} failed: ${message}`);
            // Returned as an output (not thrown) so that the agent can correct its input.
            return {
                output: `Tool "${name}" failed: ${message.replace(/\.+$/, '')}. Adjust the input or try a different approach.`,
                metadata: { error: true, errorMessage: message },
            };
        }
    };
};

/**
 * Sets the run's default revision on a tool input that doesn't name one
 * (`HEAD` is the schema default of some tools, so it counts as unset).
 */
export const applyDefaultRef = <TInput extends Record<string, unknown>>(input: TInput, defaultRef: string | undefined, acceptsRef: boolean): TInput => {
    if (!defaultRef || !acceptsRef) {
        return input;
    }
    const ref = typeof input.ref === 'string' ? input.ref.trim() : '';
    return ref === '' || ref === 'HEAD' ? { ...input, ref: defaultRef } : input;
};

/**
 * Converts a shared tool definition (see `features/tools`) into an AI SDK tool
 * wrapped with the Deep Search middleware.
 */
export const toDeepSearchTool = <TName extends string, TShape extends z.ZodRawShape, TMetadata>(
    def: ToolDefinition<TName, TShape, TMetadata>,
    toolContext: ToolContext,
    ctx: RunContext,
) => {
    const execute = withToolMiddleware<z.infer<z.ZodObject<TShape>>>(
        def.name,
        (input) => def.execute(input, toolContext) as Promise<ToolResult<unknown>>,
        ctx,
        { cacheable: def.isIdempotent },
    );
    // Applied before the middleware, so that the cache key includes the revision.
    const acceptsRef = 'ref' in def.inputSchema.shape;

    return tool({
        description: def.description,
        inputSchema: def.inputSchema,
        title: def.title,
        execute: async (input, { toolCallId }) => (await execute(applyDefaultRef(input, ctx.defaultRef, acceptsRef), { toolCallId })) as ToolResult<TMetadata>,
        toModelOutput: ({ output }) => ({
            type: "content",
            value: [{ type: "text", text: output.output }],
        }),
    });
};
