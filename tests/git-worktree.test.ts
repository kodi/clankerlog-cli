import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { detectGitWorktree } from "../src/git-worktree.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true })));
});

describe("git worktree detection", () => {
  it("returns undefined for non-git directories", async () => {
    const dir = await makeTempDir();
    await expect(detectGitWorktree(dir)).resolves.toBeUndefined();
  });

  it("returns undefined for normal git repositories", async () => {
    const base = await makeTempDir();
    const repo = await initGitRepo(path.join(base, "my-repo"));

    await expect(detectGitWorktree(repo)).resolves.toBeUndefined();
  });

  it("detects a linked git worktree and resolves the original repository name and root", async () => {
    const base = await makeTempDir();
    const repo = await initGitRepo(path.join(base, "clankerlog-cli"));
    const wt = path.join(base, "wt-feature-xyz");

    await git(["worktree", "add", "-b", "feat/xyz", wt], repo);

    const resolvedRepo = await realpath(repo);
    const resolvedWt = await realpath(wt);

    await expect(detectGitWorktree(wt)).resolves.toEqual({
      commonDir: path.join(resolvedRepo, ".git"),
      repoName: "clankerlog-cli",
      repoRoot: resolvedRepo,
      worktreeRoot: resolvedWt,
    });
  });

  it("detects a linked worktree from a nested subdirectory inside the worktree", async () => {
    const base = await makeTempDir();
    const repo = await initGitRepo(path.join(base, "my-monorepo"));
    const wt = path.join(base, "agent-sandbox-999");

    await git(["worktree", "add", "-b", "feat/sub", wt], repo);
    const nested = path.join(wt, "packages", "cli");
    await mkdir(nested, { recursive: true });

    const resolvedRepo = await realpath(repo);
    const resolvedWt = await realpath(wt);

    await expect(detectGitWorktree(nested)).resolves.toEqual({
      commonDir: path.join(resolvedRepo, ".git"),
      repoName: "my-monorepo",
      repoRoot: resolvedRepo,
      worktreeRoot: resolvedWt,
    });
  });

  it("handles relative gitdir pointers and CRLF endings", async () => {
    const base = await makeTempDir();
    const repo = await initGitRepo(path.join(base, "relative-repo"));
    const wt = path.join(base, "wt-rel");

    await git(["worktree", "add", "-b", "feat/rel", wt], repo);
    await writeFile(path.join(wt, ".git"), "gitdir: ../relative-repo/.git/worktrees/wt-rel\r\n");

    const resolvedRepo = await realpath(repo);
    const resolvedWt = await realpath(wt);

    await expect(detectGitWorktree(wt)).resolves.toEqual({
      commonDir: path.join(resolvedRepo, ".git"),
      repoName: "relative-repo",
      repoRoot: resolvedRepo,
      worktreeRoot: resolvedWt,
    });
  });

  it("detects a worktree backed by a bare .git repository and strips the .git suffix", async () => {
    const base = await makeTempDir();
    const source = await initGitRepo(path.join(base, "source"));
    const bare = path.join(base, "awesome-app.git");
    const wt = path.join(base, "wt-main");

    await git(["clone", "--bare", source, bare], base);
    await git(["worktree", "add", wt, "main"], bare);

    const resolvedBare = await realpath(bare);
    const resolvedWt = await realpath(wt);

    await expect(detectGitWorktree(wt)).resolves.toEqual({
      commonDir: resolvedBare,
      repoName: "awesome-app",
      repoRoot: resolvedBare,
      worktreeRoot: resolvedWt,
    });
  });

  it("detects a worktree backed by a .bare hub directory and uses the parent folder name", async () => {
    const base = await makeTempDir();
    const source = await initGitRepo(path.join(base, "source"));
    const hub = path.join(base, "hub-project");
    const bare = path.join(hub, ".bare");
    const wt = path.join(hub, "feature-branch");

    await mkdir(hub, { recursive: true });
    await git(["clone", "--bare", source, bare], base);
    await git(["worktree", "add", "-b", "feat/hub", wt], bare);

    const resolvedHub = await realpath(hub);
    const resolvedBare = await realpath(bare);
    const resolvedWt = await realpath(wt);

    await expect(detectGitWorktree(wt)).resolves.toEqual({
      commonDir: resolvedBare,
      repoName: "hub-project",
      repoRoot: resolvedHub,
      worktreeRoot: resolvedWt,
    });
  });

  it("does not misclassify git submodules as worktrees (standalone or inside a worktree)", async () => {
    const base = await makeTempDir();
    const child = await initGitRepo(path.join(base, "child-lib"));
    const parent = await initGitRepo(path.join(base, "parent-app"));

    await git(
      ["-c", "protocol.file.allow=always", "submodule", "add", child, "libs/child"],
      parent,
    );
    await git(["commit", "-m", "add submodule"], parent);

    await expect(detectGitWorktree(path.join(parent, "libs", "child"))).resolves.toBeUndefined();

    const wt = path.join(base, "wt-parent");
    await git(["worktree", "add", "-b", "feat/submod", wt], parent);
    await git(["-c", "protocol.file.allow=always", "submodule", "update", "--init"], wt);

    await expect(detectGitWorktree(path.join(wt, "libs", "child"))).resolves.toBeUndefined();
  });

  it("does not misclassify --separate-git-dir repositories as worktrees", async () => {
    const base = await makeTempDir();
    const repo = path.join(base, "separate-app");
    const gitDir = path.join(base, "external-gitdir");

    await mkdir(repo, { recursive: true });
    await git(["init", "-b", "main", `--separate-git-dir=${gitDir}`], repo);

    await expect(detectGitWorktree(repo)).resolves.toBeUndefined();
  });

  it("returns undefined for dangling or malformed .git pointer files", async () => {
    const base = await makeTempDir();
    const dangling = path.join(base, "dangling");
    const malformed = path.join(base, "malformed");

    await mkdir(dangling, { recursive: true });
    await mkdir(malformed, { recursive: true });
    await writeFile(path.join(dangling, ".git"), "gitdir: /nonexistent/path/worktrees/x\n");
    await writeFile(path.join(malformed, ".git"), "not a gitdir pointer\n");

    await expect(detectGitWorktree(dangling)).resolves.toBeUndefined();
    await expect(detectGitWorktree(malformed)).resolves.toBeUndefined();
  });
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "clankerlog-wt-"));
  tempDirs.push(dir);
  return dir;
}

async function initGitRepo(repoPath: string): Promise<string> {
  await mkdir(repoPath, { recursive: true });
  await git(["init", "-b", "main"], repoPath);
  await git(["config", "user.email", "test@example.com"], repoPath);
  await git(["config", "user.name", "Test User"], repoPath);
  await writeFile(path.join(repoPath, "README.md"), "# test\n");
  await git(["add", "README.md"], repoPath);
  await git(["commit", "-m", "initial commit"], repoPath);
  return repoPath;
}

async function git(args: readonly string[], cwd: string): Promise<void> {
  await execFileAsync("git", args, { cwd });
}
