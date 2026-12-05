import { parentPort } from "worker_threads";
import { extractFile, ExtractFileInput, FileResult } from "./index.js";

export type WorkerRequest = { id: number; input: ExtractFileInput };
export type WorkerResponse = { id: number; result: FileResult };

parentPort?.on("message", (message: WorkerRequest) => {
    let result: FileResult;
    try {
        result = extractFile(message.input);
    } catch (error) {
        result = { status: "ERROR", reason: "extract_error", message: error instanceof Error ? error.message : String(error) };
    }
    parentPort?.postMessage({ id: message.id, result } satisfies WorkerResponse);
});
