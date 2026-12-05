import { spawn } from "child_process";

/**
 * Low level git plumbing used by sweeps. Works on bare and non-bare repositories
 * (`git -C <path>`), always against an explicit commit.
 */

export type TreeEntry = {
    mode: string;
    type: "blob" | "commit" | "tree";
    oid: string;
    /** Null for non-blobs. */
    size: number | null;
    path: string;
};

type RunGitResult = { code: number; stdout: Buffer; stderr: string };

export const runGit = (
    repoPath: string,
    args: string[],
    options: { signal?: AbortSignal; input?: string; maxBuffer?: number } = {},
): Promise<RunGitResult> => {
    return new Promise((resolve, reject) => {
        const child = spawn("git", ["-C", repoPath, "-c", "core.quotepath=off", ...args], {
            signal: options.signal,
            stdio: ["pipe", "pipe", "pipe"],
            env: {
                ...process.env,
                GIT_TERMINAL_PROMPT: "0",
                // Never let a sweep trigger network access (e.g. lazy fetches of partial clones).
                GIT_NO_LAZY_FETCH: "1",
            },
        });
        const maxBuffer = options.maxBuffer ?? 512 * 1024 * 1024;
        const chunks: Buffer[] = [];
        let size = 0;
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBuffer) {
                child.kill();
                reject(new Error(`git ${args[0]} output exceeded ${maxBuffer} bytes`));
                return;
            }
            chunks.push(chunk);
        });
        child.stderr.on("data", (chunk: Buffer) => {
            if (stderr.length < 10_000) {
                stderr += chunk.toString();
            }
        });
        child.on("error", reject);
        child.on("close", (code) => {
            resolve({ code: code ?? -1, stdout: Buffer.concat(chunks), stderr });
        });
        if (options.input !== undefined) {
            child.stdin.end(options.input);
        } else {
            child.stdin.end();
        }
    });
};

/** Resolves `ref` to a commit hash, or null if it does not exist. */
export const resolveCommit = async (repoPath: string, ref: string, signal?: AbortSignal): Promise<string | null> => {
    const { code, stdout } = await runGit(repoPath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { signal });
    if (code !== 0) {
        return null;
    }
    return stdout.toString().trim();
};

/** Lists every entry of `commit` recursively (blobs and submodules). */
export const listTree = async (repoPath: string, commit: string, signal?: AbortSignal): Promise<TreeEntry[]> => {
    const { code, stdout, stderr } = await runGit(repoPath, ["ls-tree", "-r", "-z", "-l", "--full-tree", commit], { signal });
    if (code !== 0) {
        throw new Error(`git ls-tree failed: ${stderr.trim()}`);
    }
    const entries: TreeEntry[] = [];
    for (const line of stdout.toString("utf8").split("\0")) {
        if (line.length === 0) {
            continue;
        }
        // <mode> SP <type> SP <object> SP+ <size> TAB <path>
        const tab = line.indexOf("\t");
        const [mode, type, oid, size] = line.slice(0, tab).split(/ +/);
        entries.push({
            mode,
            type: type as TreeEntry["type"],
            oid,
            size: size === "-" ? null : Number(size),
            path: line.slice(tab + 1),
        });
    }
    return entries;
};

let grepRegexFlag: "-P" | "-E" | undefined;

/**
 * Returns the paths of all text files of `commit` whose content matches any of `patterns`.
 * Uses Perl-compatible regular expressions when git supports them (closest to JavaScript),
 * otherwise POSIX extended regular expressions.
 */
export const grepFiles = async (repoPath: string, commit: string, patterns: string[], signal?: AbortSignal): Promise<Set<string>> => {
    const run = (flag: "-P" | "-E") => runGit(repoPath, [
        "grep", "-I", "-l", "-z", "--no-color", flag,
        ...patterns.flatMap((p) => ["-e", p]),
        commit, "--",
    ], { signal });

    let flag = grepRegexFlag ?? "-P";
    let result = await run(flag);
    if (result.code > 1 && flag === "-P" && /perl|pcre/i.test(result.stderr)) {
        flag = "-E";
        result = await run(flag);
    }
    if (result.code > 1) {
        throw new Error(`git grep failed: ${result.stderr.trim()}`);
    }
    grepRegexFlag = flag;

    const prefix = `${commit}:`;
    const paths = new Set<string>();
    for (const item of result.stdout.toString("utf8").split("\0")) {
        if (item.length === 0) {
            continue;
        }
        paths.add(item.startsWith(prefix) ? item.slice(prefix.length) : item);
    }
    return paths;
};

/**
 * Reads blobs with `git cat-file --batch`, calling `onBlob` for each, in order.
 */
export const readBlobs = async (
    repoPath: string,
    oids: string[],
    onBlob: (oid: string, content: Buffer) => Promise<void> | void,
    signal?: AbortSignal,
): Promise<void> => {
    if (oids.length === 0) {
        return;
    }

    await new Promise<void>((resolve, reject) => {
        const child = spawn("git", ["-C", repoPath, "cat-file", "--batch"], {
            signal,
            stdio: ["pipe", "pipe", "pipe"],
            env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
        });

        let buffer = Buffer.alloc(0);
        let pending: Promise<void> = Promise.resolve();
        let stderr = "";
        let failed = false;

        const fail = (error: Error) => {
            if (!failed) {
                failed = true;
                child.kill();
                reject(error);
            }
        };

        const drain = () => {
            while (true) {
                const newline = buffer.indexOf(0x0a);
                if (newline === -1) {
                    return;
                }
                const header = buffer.subarray(0, newline).toString("utf8");
                const parts = header.split(" ");
                if (parts[1] === "missing") {
                    fail(new Error(`Object ${parts[0]} is missing`));
                    return;
                }
                const size = Number(parts[2]);
                // header \n content \n
                if (buffer.length < newline + 1 + size + 1) {
                    return;
                }
                const content = Buffer.from(buffer.subarray(newline + 1, newline + 1 + size));
                buffer = buffer.subarray(newline + 1 + size + 1);
                const oid = parts[0];
                pending = pending.then(() => onBlob(oid, content));
                pending.catch(fail);
            }
        };

        child.stdout.on("data", (chunk: Buffer) => {
            buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
            drain();
        });
        child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString();
        });
        child.on("error", fail);
        child.on("close", (code) => {
            if (failed) {
                return;
            }
            if (code !== 0) {
                fail(new Error(`git cat-file failed: ${stderr.trim()}`));
                return;
            }
            pending.then(() => resolve(), fail);
        });

        child.stdin.on("error", fail);
        child.stdin.end(oids.join("\n") + "\n");
    });
};
