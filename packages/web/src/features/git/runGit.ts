import 'server-only';

import { execFile, spawn } from "child_process";

/** Most output read from one git command. */
export const MAX_GIT_OUTPUT_BYTES = 32 * 1024 * 1024;

export class GitTimeoutError extends Error {}

/**
 * Runs a git command in `cwd` and returns its standard output. The process is
 * killed when it runs longer than `timeoutMs` (GitTimeoutError). Other
 * failures reject with git's error message.
 */
export const runGit = (cwd: string, args: string[], timeoutMs: number) => new Promise<string>((resolve, reject) => {
    execFile('git', args, { cwd, timeout: timeoutMs, maxBuffer: MAX_GIT_OUTPUT_BYTES, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
        if (error) {
            if ((error as NodeJS.ErrnoException & { killed?: boolean }).killed) {
                reject(new GitTimeoutError(`git ${args[0]} timed out`));
                return;
            }
            reject(new Error(stderr?.toString().trim() || error.message));
            return;
        }
        resolve(stdout.toString());
    });
});

export type GitStreamResult = {
    /** Exit code of git; null when the process was killed. */
    exitCode: number | null;
    stderr: string;
    /** `onRecord` asked to stop: the remaining output was not read. */
    stopped: boolean;
    timedOut: boolean;
    aborted: boolean;
};

/**
 * Runs a git command and passes its output to `onRecord` one record at a
 * time (records end with `separator`). Returning `false` from `onRecord` stops
 * the command: the rest of the output is not needed. Never rejects because of
 * git's exit code; the caller decides what the code means.
 */
export const streamGit = (
    cwd: string,
    args: string[],
    {
        timeoutMs,
        signal,
        separator = '\n',
        maxRecordBytes = 1024 * 1024,
        env,
        onRecord,
    }: {
        timeoutMs: number;
        signal?: AbortSignal;
        /** Environment variables added to the server's. */
        env?: Record<string, string>;
        separator?: string;
        /** Longer records are cut to this length. */
        maxRecordBytes?: number;
        onRecord: (record: string) => boolean | void;
    },
) => new Promise<GitStreamResult>((resolve, reject) => {
    if (signal?.aborted) {
        resolve({ exitCode: null, stderr: '', stopped: false, timedOut: false, aborted: true });
        return;
    }

    const child = spawn('git', args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: env ? { ...process.env, ...env } : process.env,
    });
    let stopped = false;
    let timedOut = false;
    let aborted = false;
    let buffer = '';
    let stderr = '';

    const kill = () => {
        if (child.exitCode === null && !child.killed) {
            child.kill('SIGKILL');
        }
    };
    const timer = setTimeout(() => {
        timedOut = true;
        kill();
    }, timeoutMs);
    const onAbort = () => {
        aborted = true;
        kill();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const emit = (record: string) => {
        if (stopped) {
            return;
        }
        if (onRecord(record.length > maxRecordBytes ? record.slice(0, maxRecordBytes) : record) === false) {
            stopped = true;
            kill();
        }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
        if (stopped) {
            return;
        }
        buffer += chunk;
        let index = buffer.indexOf(separator);
        while (index !== -1 && !stopped) {
            emit(buffer.slice(0, index));
            buffer = buffer.slice(index + separator.length);
            index = buffer.indexOf(separator);
        }
        // A record without its separator yet: keep at most a little more than one record.
        if (buffer.length > maxRecordBytes * 2) {
            buffer = buffer.slice(0, maxRecordBytes);
        }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
        if (stderr.length < 64 * 1024) {
            stderr += chunk;
        }
    });
    child.on('error', (error) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(error);
    });
    child.on('close', (code) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (!stopped && buffer.length > 0) {
            emit(buffer);
        }
        resolve({ exitCode: code, stderr: stderr.trim(), stopped, timedOut, aborted });
    });
});
