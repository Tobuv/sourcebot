import type { QuickJSContext, QuickJSHandle, QuickJSWASMModule } from "quickjs-emscripten-core";

/**
 * A minimal JavaScript sandbox built on QuickJS compiled to WebAssembly. The
 * code runs in a fresh interpreter with no file system, network, process,
 * timers or module loading: the only way out is the host functions passed in,
 * which receive and return JSON values.
 */

export type SandboxLimits = {
    /** Memory available to the interpreter. */
    memoryBytes: number;
    /** Time spent executing JavaScript, excluding time waiting for host calls. */
    cpuTimeMs: number;
    /** Total time, including host calls. */
    wallTimeMs: number;
    /** Maximum number of host calls. */
    maxHostCalls: number;
    /** Maximum number of host calls running at the same time. */
    hostConcurrency: number;
    /** Maximum size of the JSON result. */
    maxResultChars: number;
    /** Maximum total size of the console output. */
    maxLogChars: number;
};

export const DEFAULT_SANDBOX_LIMITS: SandboxLimits = {
    memoryBytes: 128 * 1024 * 1024,
    cpuTimeMs: 60_000,
    wallTimeMs: 5 * 60_000,
    maxHostCalls: 500,
    hostConcurrency: 4,
    maxResultChars: 20_000,
    maxLogChars: 10_000,
};

export type HostFunction = (args: unknown[]) => Promise<unknown>;

export type SandboxResult = {
    ok: boolean;
    /** JSON of the value returned by the code (truncated), or undefined. */
    result?: string;
    resultTruncated: boolean;
    error?: string;
    logs: string[];
    logsTruncated: boolean;
    hostCalls: number;
    durationMs: number;
};

class SandboxError extends Error { }

/**
 * Every run gets its own WebAssembly instance (~5ms). A run that is stopped
 * while host calls are pending cannot be torn down cleanly (QuickJS asserts
 * that every object was freed, which aborts the instance), so such an
 * instance is abandoned to the garbage collector instead of being shared.
 */
const newQuickJS = async (): Promise<QuickJSWASMModule> => {
    const [{ newQuickJSWASMModuleFromVariant }, variant] = await Promise.all([
        import("quickjs-emscripten-core"),
        import("@jitl/quickjs-singlefile-cjs-release-sync"),
    ]);
    return newQuickJSWASMModuleFromVariant((variant as { default?: unknown }).default as never ?? variant as never);
};

/**
 * JavaScript evaluated before the user's code. Wraps the raw `__host` bridge
 * (JSON in, JSON out) into async functions and captures console output.
 */
const buildPrelude = (namespace: string, functionNames: string[]) => `
(() => {
    const host = globalThis.__host;
    delete globalThis.__host;
    const toText = (value) => {
        if (typeof value === 'string') return value;
        try { return JSON.stringify(value); } catch { return String(value); }
    };
    const log = (level) => (...args) => globalThis.__log(level, args.map(toText).join(' '));
    globalThis.console = { log: log('log'), info: log('info'), warn: log('warn'), error: log('error'), debug: log('debug') };
    const api = {};
    for (const name of ${JSON.stringify(functionNames)}) {
        api[name] = async (...args) => {
            const json = await host(name, JSON.stringify(args));
            return json === undefined ? undefined : JSON.parse(json);
        };
    }
    globalThis.${namespace} = Object.freeze(api);
})();
`;

/** Converts the returned value to JSON inside the sandbox (Maps and Sets included). */
const RESULT_WRAPPER = (code: string) => `
(async () => {
    const __value = await (async () => {
${code}
    })();
    if (__value === undefined) return undefined;
    return JSON.stringify(__value, (key, value) =>
        value instanceof Map ? Object.fromEntries(value) :
        value instanceof Set ? [...value] :
        typeof value === 'bigint' ? value.toString() :
        value, 2);
})()
`;

const describeError = (ctx: QuickJSContext, handle: QuickJSHandle) => {
    const dumped = ctx.dump(handle);
    if (dumped && typeof dumped === 'object') {
        const { name, message, stack } = dumped as { name?: string, message?: string, stack?: string };
        const location = typeof stack === 'string'
            ? stack.split('\n').map((line) => line.trim()).filter((line) => line.includes('eval.js')).slice(0, 3).join('; ')
            : '';
        // The user's code starts on line 3 of the wrapper.
        const adjusted = location.replace(/eval\.js:(\d+):(\d+)/g, (_, line, column) => `line ${Math.max(1, Number(line) - 3)}:${column}`);
        return `${name ?? 'Error'}: ${message ?? String(dumped)}${adjusted ? ` (at ${adjusted})` : ''}`;
    }
    return String(dumped);
};

/**
 * Runs `code` as the body of an async function and returns the JSON of its
 * return value. Host functions are exposed as `<namespace>.<name>(...)`.
 */
export const runSandbox = async ({
    code,
    namespace = 'sb',
    hostFunctions,
    limits: limitOverrides = {},
    abortSignal,
}: {
    code: string;
    namespace?: string;
    hostFunctions: Record<string, HostFunction>;
    limits?: Partial<SandboxLimits>;
    abortSignal?: AbortSignal;
}): Promise<SandboxResult> => {
    const limits = { ...DEFAULT_SANDBOX_LIMITS, ...limitOverrides };
    const startedAt = Date.now();
    const wallDeadline = startedAt + limits.wallTimeMs;
    const logs: string[] = [];
    let logChars = 0;
    let logsTruncated = false;
    let hostCalls = 0;
    let activeHostCalls = 0;
    const hostQueue: (() => void)[] = [];
    const pendingHostCalls = new Set<Promise<unknown>>();

    // CPU time is the time spent inside the interpreter.
    let cpuTimeMs = 0;
    let enteredAt: number | undefined;
    let stopReason: string | undefined;

    const QuickJS = await newQuickJS();
    const ctx = QuickJS.newContext();
    // Whether the interpreter can be freed; see newQuickJS.
    let abandon = false;
    // Set when the run is over: host calls finishing later must not touch the interpreter.
    let closed = false;
    const isClosed = () => closed || !ctx.alive;
    const runtime = ctx.runtime;
    runtime.setMemoryLimit(limits.memoryBytes);
    runtime.setMaxStackSize(1024 * 1024);
    runtime.setInterruptHandler(() => {
        const now = Date.now();
        if (abortSignal?.aborted) {
            stopReason = 'The analysis was canceled.';
        } else if (now > wallDeadline) {
            stopReason = `The analysis exceeded the time limit of ${Math.round(limits.wallTimeMs / 1000)}s.`;
        } else if (cpuTimeMs + (enteredAt ? now - enteredAt : 0) > limits.cpuTimeMs) {
            stopReason = `The analysis exceeded the CPU time limit of ${Math.round(limits.cpuTimeMs / 1000)}s.`;
        }
        return !!stopReason;
    });

    const inVm = <T>(fn: () => T): T => {
        enteredAt = Date.now();
        try {
            return fn();
        } finally {
            cpuTimeMs += Date.now() - enteredAt;
            enteredAt = undefined;
        }
    };
    const runJobs = () => {
        if (isClosed()) {
            return;
        }
        inVm(() => {
            const result = runtime.executePendingJobs();
            if (result.error) {
                result.error.dispose();
            }
        });
    };

    const acquireSlot = () => new Promise<void>((resolve) => {
        if (activeHostCalls < limits.hostConcurrency) {
            activeHostCalls++;
            resolve();
        } else {
            hostQueue.push(() => {
                activeHostCalls++;
                resolve();
            });
        }
    });
    const releaseSlot = () => {
        activeHostCalls--;
        hostQueue.shift()?.();
    };

    try {
        const logFn = ctx.newFunction('__log', (levelHandle, messageHandle) => {
            const level = ctx.getString(levelHandle);
            const message = ctx.getString(messageHandle);
            const line = level === 'log' || level === 'info' ? message : `[${level}] ${message}`;
            if (logChars + line.length > limits.maxLogChars) {
                logsTruncated = true;
                return;
            }
            logChars += line.length;
            logs.push(line);
        });
        ctx.setProp(ctx.global, '__log', logFn);
        logFn.dispose();

        const hostFn = ctx.newFunction('__host', (nameHandle, argsHandle) => {
            const name = ctx.getString(nameHandle);
            const argsJson = ctx.getString(argsHandle);
            const deferred = ctx.newPromise();
            const reject = (message: string) => {
                if (isClosed()) {
                    return;
                }
                const error = ctx.newError(message);
                deferred.reject(error);
                error.dispose();
            };

            const fn = Object.prototype.hasOwnProperty.call(hostFunctions, name) ? hostFunctions[name] : undefined;
            if (!fn) {
                reject(`Unknown function ${namespace}.${name}`);
            } else if (hostCalls >= limits.maxHostCalls) {
                reject(`Too many ${namespace} calls: the limit is ${limits.maxHostCalls} per analysis. Narrow the analysis or make fewer, larger calls.`);
            } else {
                hostCalls++;
                const call = (async () => {
                    await acquireSlot();
                    try {
                        if (abortSignal?.aborted || Date.now() > wallDeadline) {
                            throw new SandboxError('The analysis was stopped.');
                        }
                        const value = await fn(JSON.parse(argsJson) as unknown[]);
                        if (isClosed()) {
                            return;
                        }
                        const json = value === undefined ? ctx.undefined : ctx.newString(JSON.stringify(value));
                        deferred.resolve(json);
                        json.dispose();
                    } catch (error) {
                        reject(error instanceof Error ? error.message : String(error));
                    } finally {
                        releaseSlot();
                    }
                })();
                pendingHostCalls.add(call);
                call.finally(() => pendingHostCalls.delete(call));
            }
            deferred.settled.then(runJobs);
            return deferred.handle;
        });
        ctx.setProp(ctx.global, '__host', hostFn);
        hostFn.dispose();

        const prelude = inVm(() => ctx.evalCode(buildPrelude(namespace, Object.keys(hostFunctions)), 'prelude.js'));
        if (prelude.error) {
            const message = describeError(ctx, prelude.error);
            prelude.error.dispose();
            throw new Error(`Sandbox setup failed: ${message}`);
        }
        prelude.value.dispose();

        const evaluated = inVm(() => ctx.evalCode(RESULT_WRAPPER(code), 'eval.js'));
        if (evaluated.error) {
            const error = stopReason ?? describeError(ctx, evaluated.error);
            evaluated.error.dispose();
            return { ok: false, error, resultTruncated: false, logs, logsTruncated, hostCalls, durationMs: Date.now() - startedAt };
        }

        const settled = ctx.resolvePromise(evaluated.value);
        evaluated.value.dispose();
        runJobs();

        // Stop waiting when the time runs out or the run is canceled, even if a
        // host call is still pending.
        let onAbort: (() => void) | undefined;
        let timer: NodeJS.Timeout | undefined;
        const stopped = new Promise<'stopped'>((resolve) => {
            timer = setTimeout(() => resolve('stopped'), Math.max(0, wallDeadline - Date.now()));
            onAbort = () => resolve('stopped');
            abortSignal?.addEventListener('abort', onAbort, { once: true });
        });
        const outcome = await Promise.race([settled, stopped]);
        clearTimeout(timer);
        if (onAbort) {
            abortSignal?.removeEventListener('abort', onAbort);
        }

        if (outcome === 'stopped') {
            abandon = true;
            return {
                ok: false,
                error: abortSignal?.aborted ? 'The analysis was canceled.' : `The analysis exceeded the time limit of ${Math.round(limits.wallTimeMs / 1000)}s.`,
                resultTruncated: false,
                logs,
                logsTruncated,
                hostCalls,
                durationMs: Date.now() - startedAt,
            };
        }

        if (outcome.error) {
            const error = stopReason ?? describeError(ctx, outcome.error);
            outcome.error.dispose();
            return { ok: false, error, resultTruncated: false, logs, logsTruncated, hostCalls, durationMs: Date.now() - startedAt };
        }

        const json = ctx.dump(outcome.value) as string | undefined;
        outcome.value.dispose();
        const resultTruncated = typeof json === 'string' && json.length > limits.maxResultChars;
        return {
            ok: true,
            result: resultTruncated ? json!.slice(0, limits.maxResultChars) : json,
            resultTruncated,
            logs,
            logsTruncated,
            hostCalls,
            durationMs: Date.now() - startedAt,
        };
    } finally {
        closed = true;
        if (abandon || pendingHostCalls.size > 0 || runtime.hasPendingJob()) {
            // Dropped without freeing; the garbage collector reclaims the instance.
        } else {
            try {
                ctx.dispose();
            } catch {
                // Freeing failed: the instance is dropped with the context.
            }
        }
    }
};
