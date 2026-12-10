import { createLogger } from "@sourcebot/shared";
import { tool } from "ai";
import { z } from "zod";
import type { ToolContext, ToolDefinition, ToolResult } from "@/features/tools/types";
import { MAX_TOOL_OUTPUT_CHARS } from "../constants";
import type { RunContext } from "./context";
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
]);

const DEFAULT_TOOL_TIMEOUT_MS = 2 * 60 * 1000;

const describeQuery = (input: Record<string, unknown>) => {
    const value = input.pattern ?? input.query ?? input.symbol ?? input.path ?? input.base ?? input.conversation ?? '';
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
    return `Repository ${outOfScope.map((repo) => `"${repo}"`).join(', ')} is outside of the search scope of this conversation. Only these repositories can be used: ${scopeRepos.join(', ')}.`;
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

type ExecuteFn<TInput> = (input: TInput) => Promise<ToolResult<unknown>>;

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

    return async (input) => {
        const scopeError = checkRepoScope(input, ctx.scopeRepos);
        if (scopeError) {
            return { output: scopeError, metadata: { error: true } };
        }

        const cacheKey = `${name}:${JSON.stringify(input)}`;
        if (cacheable) {
            const cached = ctx.toolCache.get(cacheKey);
            if (cached) {
                return {
                    ...cached,
                    output: `[Same call already made earlier in this run; returning the previous result.]\n${cached.output}`,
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
            return finalResult;
        } catch (error) {
            if (ctx.abortSignal.aborted) {
                throw error;
            }
            const message = error instanceof Error ? error.message : String(error);
            logger.warn(`Tool ${name} failed: ${message}`);
            return {
                output: `Tool "${name}" failed: ${message}. Adjust the input or try a different approach.`,
                metadata: { error: true },
            };
        }
    };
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

    return tool({
        description: def.description,
        inputSchema: def.inputSchema,
        title: def.title,
        execute: async (input) => (await execute(input)) as ToolResult<TMetadata>,
        toModelOutput: ({ output }) => ({
            type: "content",
            value: [{ type: "text", text: output.output }],
        }),
    });
};
