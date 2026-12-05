import { createScopeMatcher, findMatchingGlob, SweepPlan, SystemSkipReason } from "@sourcebot/shared";
import { mkdir, writeFile } from "fs/promises";
import path from "path";
import { grepFiles, listTree, readBlobs } from "./git.js";

export type ScopeFile = {
    path: string;
    oid: string;
    size: number | null;
    /** Set when the system skips the file (it is never passed to an extractor). */
    systemSkip?: SystemSkipReason;
};

export type ScopeCandidate = {
    path: string;
    /** False: outside of the scope but matched a content signature. True: in scope but matched none. */
    inScope: boolean;
    explainedBy?: string;
};

export type RepoSnapshot = {
    commit: string;
    filesTotal: number;
    /** Every file in scope, sorted by path. */
    files: ScopeFile[];
    candidates: ScopeCandidate[];
    /** Directory holding the exported files (same relative paths as in the repository). */
    dir: string;
};

const LFS_POINTER_PREFIX = Buffer.from("version https://git-lfs.github.com/spec/v1");
const BINARY_SNIFF_BYTES = 8000;

export const isLfsPointer = (content: Buffer) =>
    content.length < 1024 && content.subarray(0, LFS_POINTER_PREFIX.length).equals(LFS_POINTER_PREFIX);

export const isBinary = (content: Buffer) =>
    content.subarray(0, BINARY_SNIFF_BYTES).includes(0);

/** Resolves `relativePath` inside `root`, refusing paths that escape it. */
export const safeJoin = (root: string, relativePath: string): string => {
    const resolvedRoot = path.resolve(root);
    const resolved = path.resolve(resolvedRoot, relativePath);
    if (!resolved.startsWith(resolvedRoot + path.sep)) {
        throw new Error(`Refusing to write outside of the snapshot directory: ${relativePath}`);
    }
    return resolved;
};

/**
 * Exports the files of `commit` that are in the plan's scope into `destDir` and runs the
 * scope check (layer 1): every text file of the commit is matched against the plan's
 * content signatures.
 */
export const exportRepoSnapshot = async ({
    repoPath,
    commit,
    plan,
    destDir,
    maxFileBytes,
    signal,
}: {
    repoPath: string;
    commit: string;
    plan: SweepPlan;
    destDir: string;
    maxFileBytes: number;
    signal?: AbortSignal;
}): Promise<RepoSnapshot> => {
    const isInScope = createScopeMatcher(plan.scope.include, plan.scope.exclude);
    const entries = await listTree(repoPath, commit, signal);

    const files: ScopeFile[] = [];
    const toRead = new Map<string, ScopeFile[]>();

    for (const entry of entries) {
        if (entry.type === "tree" || !isInScope(entry.path)) {
            continue;
        }
        const file: ScopeFile = { path: entry.path, oid: entry.oid, size: entry.size };
        files.push(file);

        if (entry.type === "commit") {
            file.systemSkip = "submodule";
        } else if (entry.mode === "120000") {
            file.systemSkip = "symlink";
        } else if (entry.size !== null && entry.size > maxFileBytes) {
            file.systemSkip = "too_large";
        } else {
            const list = toRead.get(entry.oid) ?? [];
            list.push(file);
            toRead.set(entry.oid, list);
        }
    }

    await mkdir(destDir, { recursive: true });
    await readBlobs(repoPath, [...toRead.keys()], async (oid, content) => {
        for (const file of toRead.get(oid) ?? []) {
            if (isLfsPointer(content)) {
                file.systemSkip = "lfs_pointer";
                continue;
            }
            if (isBinary(content)) {
                file.systemSkip = "binary";
                continue;
            }
            const target = safeJoin(destDir, file.path);
            await mkdir(path.dirname(target), { recursive: true });
            await writeFile(target, content);
        }
    }, signal);

    // Layer 1: scope check.
    const matching = await grepFiles(repoPath, commit, plan.scope.contentSignature, signal);
    const blobPaths = new Set(entries.filter((e) => e.type === "blob").map((e) => e.path));
    const exclusionGlobs = plan.scope.knownExclusions.map((e) => e.glob);
    const candidates: ScopeCandidate[] = [];

    for (const matchPath of matching) {
        if (!blobPaths.has(matchPath) || isInScope(matchPath)) {
            continue;
        }
        candidates.push({
            path: matchPath,
            inScope: false,
            explainedBy: findMatchingGlob(exclusionGlobs, matchPath),
        });
    }
    for (const file of files) {
        if (!file.systemSkip && !matching.has(file.path)) {
            candidates.push({ path: file.path, inScope: true });
        }
    }

    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    candidates.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    return {
        commit,
        filesTotal: entries.filter((e) => e.type !== "tree").length,
        files,
        candidates,
        dir: destDir,
    };
};
