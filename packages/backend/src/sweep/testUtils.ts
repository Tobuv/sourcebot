import { execFileSync } from "child_process";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";

const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
        cwd,
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
            GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
        },
    }).toString().trim();

/**
 * Creates a bare repository (like the ones Sourcebot clones) containing `files`.
 * Values are file contents; `{ symlink: target }` creates a symbolic link and
 * `{ submodule: sha }` a submodule entry. Returns the bare repo path and HEAD commit.
 */
export const createTestRepo = (
    files: Record<string, string | Buffer | { symlink: string } | { submodule: string }>,
): { repoPath: string; commit: string; root: string } => {
    const root = mkdtempSync(path.join(tmpdir(), "sweep-test-"));
    const work = path.join(root, "work");
    mkdirSync(work);
    git(work, "init", "-q", "-b", "main");

    for (const [file, content] of Object.entries(files)) {
        const target = path.join(work, file);
        mkdirSync(path.dirname(target), { recursive: true });
        if (typeof content === "object" && "symlink" in content) {
            symlinkSync(content.symlink, target);
        } else if (typeof content === "object" && "submodule" in content) {
            git(work, "update-index", "--add", "--cacheinfo", `160000,${content.submodule},${file}`);
            continue;
        } else {
            writeFileSync(target, content);
        }
        git(work, "add", file);
    }
    git(work, "commit", "-q", "-m", "init");
    const repoPath = path.join(root, "repo.git");
    git(root, "clone", "-q", "--bare", work, repoPath);
    const commit = git(repoPath, "rev-parse", "HEAD");
    return { repoPath, commit, root };
};
