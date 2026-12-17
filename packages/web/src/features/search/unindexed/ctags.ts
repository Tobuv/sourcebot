import 'server-only';

import { createLogger } from "@sourcebot/shared";
import { execFile, spawn } from "child_process";
import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { GIT_LOCALE_ENV } from "./gitGrep";

const logger = createLogger('unindexed-ctags');

/** Files larger than this are not read (like unindexed search in Sourcegraph). */
const MAX_FILE_BYTES = 1024 * 1024;
/** Most bytes read for one symbol lookup. */
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
/** Kinds that are not definitions (e.g. Go import names). */
const IGNORED_KINDS = new Set(['packageName']);

export type CtagsDefinition = {
    path: string;
    lineNumber: number;
    text: string;
    kind?: string;
};

let ctagsCommand: Promise<string | undefined> | undefined;

const isUniversalCtags = (command: string) => new Promise<boolean>((resolve) => {
    execFile(command, ['--version'], { timeout: 5_000 }, (error, stdout) => {
        resolve(!error && /Universal Ctags/i.test(stdout.toString()));
    });
});

/** The universal-ctags executable (the one zoekt uses to index symbols), if installed. */
export const findCtagsCommand = () => {
    ctagsCommand ??= (async () => {
        for (const command of [process.env.CTAGS_COMMAND, 'universal-ctags', 'ctags'].filter((command): command is string => !!command)) {
            if (await isUniversalCtags(command)) {
                return command;
            }
        }
        logger.info('universal-ctags was not found: symbol definitions on branches that are not indexed are approximated.');
        return undefined;
    })();
    return ctagsCommand;
};

/**
 * Reads the contents of `paths` at `commit` with one `git cat-file --batch`.
 * Missing files and files over MAX_FILE_BYTES are left out.
 */
const readBlobs = (repoPath: string, commit: string, paths: string[], timeoutMs: number) => new Promise<Map<string, Buffer>>((resolve, reject) => {
    const child = spawn('git', ['cat-file', '--batch'], { cwd: repoPath, env: { ...process.env, ...GIT_LOCALE_ENV } });
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_TOTAL_BYTES + paths.length * 128) {
            child.kill('SIGKILL');
            return;
        }
        chunks.push(chunk);
    });
    child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
    });
    child.on('close', () => {
        clearTimeout(timer);
        const output = Buffer.concat(chunks);
        const blobs = new Map<string, Buffer>();
        let offset = 0;
        for (const filePath of paths) {
            const headerEnd = output.indexOf(0x0a, offset);
            if (headerEnd === -1) {
                break;
            }
            const header = output.subarray(offset, headerEnd).toString();
            offset = headerEnd + 1;
            // "<oid> blob <size>" or "<object> missing"
            const match = header.match(/^[0-9a-f]+ (\w+) (\d+)$/);
            if (!match) {
                continue;
            }
            const length = Number(match[2]);
            if (offset + length > output.length) {
                break;
            }
            if (match[1] === 'blob' && length <= MAX_FILE_BYTES) {
                blobs.set(filePath, output.subarray(offset, offset + length));
            }
            offset += length + 1;
        }
        resolve(blobs);
    });
    child.stdin.end(paths.map((filePath) => `${commit}:${filePath}`).join('\n') + '\n');
});

/** Runs ctags on the files in `dir` listed in `files` and returns its tags (JSON lines). */
const runCtags = (command: string, dir: string, files: string[], timeoutMs: number) => new Promise<string>((resolve, reject) => {
    const child = spawn(command, ['--options=NONE', '--output-format=json', '--fields=+n', '-f', '-', '-L', '-'], { cwd: dir });
    let stdout = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
        if (stdout.length < 64 * 1024 * 1024) {
            stdout += chunk;
        }
    });
    child.stderr.resume();
    child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
    });
    child.on('close', () => {
        clearTimeout(timer);
        resolve(stdout);
    });
    child.stdin.end(files.join('\n') + '\n');
});

/**
 * Finds the definitions of `symbol` in `paths` (files of `commit`) with
 * universal-ctags. Returns undefined when ctags is not installed.
 */
export const findDefinitionsWithCtags = async ({
    repoPath,
    commit,
    symbol,
    paths,
    timeoutMs,
}: {
    repoPath: string;
    commit: string;
    symbol: string;
    paths: string[];
    timeoutMs: number;
}): Promise<CtagsDefinition[] | undefined> => {
    const command = await findCtagsCommand();
    if (!command) {
        return undefined;
    }
    // Only plain relative paths are written to the temporary directory.
    const safePaths = paths.filter((filePath) => !path.isAbsolute(filePath) && !filePath.split('/').includes('..') && !filePath.includes('\n'));
    if (safePaths.length === 0) {
        return [];
    }

    const deadline = Date.now() + timeoutMs;
    const blobs = await readBlobs(repoPath, commit, safePaths, timeoutMs);
    const dir = await mkdtemp(path.join(tmpdir(), 'sourcebot-ctags-'));
    try {
        for (const [filePath, content] of blobs) {
            const target = path.join(dir, filePath);
            await mkdir(path.dirname(target), { recursive: true });
            await writeFile(target, content);
        }
        const output = await runCtags(command, dir, [...blobs.keys()], Math.max(1_000, deadline - Date.now()));

        const definitions: CtagsDefinition[] = [];
        const linesOf = new Map<string, string[]>();
        for (const line of output.split('\n')) {
            if (!line.trim()) {
                continue;
            }
            let tag: { _type?: string, name?: string, path?: string, line?: number, kind?: string };
            try {
                tag = JSON.parse(line);
            } catch {
                continue;
            }
            if (tag._type !== 'tag' || tag.name !== symbol || !tag.path || !tag.line || (tag.kind && IGNORED_KINDS.has(tag.kind))) {
                continue;
            }
            const filePath = tag.path.replace(/^\.\//, '');
            const content = blobs.get(filePath);
            if (!content) {
                continue;
            }
            let lines = linesOf.get(filePath);
            if (!lines) {
                lines = content.toString('utf8').split('\n');
                linesOf.set(filePath, lines);
            }
            definitions.push({
                path: filePath,
                lineNumber: tag.line,
                text: (lines[tag.line - 1] ?? '').slice(0, 2000),
                kind: tag.kind,
            });
        }
        return definitions;
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
};
