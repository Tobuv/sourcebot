import { Worker } from "worker_threads";
import type { ExtractFileInput, FileResult } from "./index.js";
import type { WorkerRequest, WorkerResponse } from "./worker.js";

const workerUrl = new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js", import.meta.url);

type Slot = {
    worker: Worker;
    busy: boolean;
};

type Task = {
    input: ExtractFileInput;
    resolve: (result: FileResult) => void;
};

/**
 * Runs declarative extractors in worker threads so that a slow file (e.g. a regular
 * expression with catastrophic backtracking) cannot block the backend. A file that
 * exceeds `timeoutMs` is reported as `timeout` and its worker is replaced.
 */
export class ExtractorPool {
    private slots: Slot[] = [];
    private queue: Task[] = [];
    private nextId = 1;
    private disposed = false;

    constructor(private size: number, private timeoutMs: number, private memoryLimitMb = 512) {
        for (let i = 0; i < size; i++) {
            this.slots.push({ worker: this.createWorker(), busy: false });
        }
    }

    private createWorker() {
        const resourceLimits = { maxOldGenerationSizeMb: this.memoryLimitMb };
        if (workerUrl.pathname.endsWith(".ts")) {
            // Running from TypeScript sources (tests): register tsx in the worker thread first.
            const bootstrap = `import("tsx/esm/api").then((m) => { m.register(); return import(${JSON.stringify(workerUrl.href)}); });`;
            return new Worker(bootstrap, { eval: true, resourceLimits });
        }
        return new Worker(workerUrl, { resourceLimits });
    }

    run(input: ExtractFileInput): Promise<FileResult> {
        if (this.disposed) {
            return Promise.reject(new Error("ExtractorPool is disposed"));
        }
        return new Promise((resolve) => {
            this.queue.push({ input, resolve });
            this.pump();
        });
    }

    private pump() {
        for (const slot of this.slots) {
            if (this.queue.length === 0) {
                return;
            }
            if (!slot.busy) {
                this.execute(slot, this.queue.shift()!);
            }
        }
    }

    private execute(slot: Slot, task: Task) {
        slot.busy = true;
        const id = this.nextId++;
        const worker = slot.worker;
        let settled = false;

        const finish = (result: FileResult, replaceWorker: boolean) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            worker.off("message", onMessage);
            worker.off("error", onError);
            worker.off("exit", onExit);
            if (replaceWorker && !this.disposed) {
                void worker.terminate();
                slot.worker = this.createWorker();
            }
            slot.busy = false;
            task.resolve(result);
            this.pump();
        };

        const onMessage = (message: WorkerResponse) => {
            if (message.id === id) {
                finish(message.result, false);
            }
        };
        const onError = (error: Error) => {
            const outOfMemory = /memory/i.test(error.message);
            finish({
                status: "ERROR",
                reason: "extract_error",
                message: outOfMemory ? "Extraction ran out of memory." : error.message,
            }, true);
        };
        const onExit = () => {
            finish({ status: "ERROR", reason: "extract_error", message: "The extractor worker exited unexpectedly." }, true);
        };
        const timer = setTimeout(() => {
            finish({ status: "ERROR", reason: "timeout", message: `Extraction took longer than ${this.timeoutMs} ms.` }, true);
        }, this.timeoutMs);

        worker.on("message", onMessage);
        worker.on("error", onError);
        worker.on("exit", onExit);
        worker.postMessage({ id, input: task.input } satisfies WorkerRequest);
    }

    async dispose() {
        this.disposed = true;
        await Promise.all(this.slots.map((slot) => slot.worker.terminate()));
        for (const task of this.queue) {
            task.resolve({ status: "ERROR", reason: "no_result", message: "The run was stopped." });
        }
        this.queue = [];
    }
}
