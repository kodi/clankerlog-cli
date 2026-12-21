import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { GitWorktreeInfo } from "../src/git-worktree.js";
import {
  defaultDisplayName,
  findAllowedProject,
  isProjectAllowed,
  loadEffectiveProjectConfig,
  resolveProjectPath,
  resolveTrackedProject,
  upsertAllowedProject,
} from "../src/project.js";
import type { GlobalConfig } from "../src/schemas.js";

describe("project allow-list", () => {
  it("resolves project paths through realpath", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "clankerlog-project-"));
    const normalizedRoot = await realpath(root);

    await expect(resolveProjectPath(root)).resolves.toBe(normalizedRoot);
  });

  it("fails closed when the project is absent from config", () => {
    const config: GlobalConfig = { allowedProjects: [], autoTrackProjects: false };

    expect(isProjectAllowed(config, "/tmp/project")).toBe(false);
    expect(findAllowedProject(config, "/tmp/project")).toBeUndefined();
  });

  it("finds exact allow-list matches", () => {
    const config: GlobalConfig = {
      allowedProjects: [{ displayName: "CLI", path: "/tmp/project" }],
      autoTrackProjects: false,
    };

    expect(findAllowedProject(config, "/tmp/project")).toEqual({
      displayName: "CLI",
      path: "/tmp/project",
    });
    expect(isProjectAllowed(config, "/tmp/project/nested")).toBe(false);
  });

  it("falls back to the original repo root in allowedProjects for linked worktrees", () => {
    const worktree: GitWorktreeInfo = {
      commonDir: "/tmp/clankerlog-cli/.git",
      repoName: "clankerlog-cli",
      repoRoot: "/tmp/clankerlog-cli",
      worktreeRoot: "/tmp/worktrees/feat-123",
    };
    const config: GlobalConfig = {
      allowedProjects: [{ displayName: "ClankerLog CLI", path: "/tmp/clankerlog-cli" }],
      autoTrackProjects: false,
    };

    expect(findAllowedProject(config, "/tmp/worktrees/feat-123", worktree)).toEqual({
      displayName: "ClankerLog CLI",
      path: "/tmp/clankerlog-cli",
    });
    expect(isProjectAllowed(config, "/tmp/worktrees/feat-123", worktree)).toBe(true);
  });

  it("prefers an explicit worktree allow-list entry over the original repo root", () => {
    const worktree: GitWorktreeInfo = {
      commonDir: "/tmp/clankerlog-cli/.git",
      repoName: "clankerlog-cli",
      repoRoot: "/tmp/clankerlog-cli",
      worktreeRoot: "/tmp/worktrees/feat-123",
    };
    const config: GlobalConfig = {
      allowedProjects: [
        { displayName: "ClankerLog CLI", path: "/tmp/clankerlog-cli" },
        { displayName: "Worktree Override", path: "/tmp/worktrees/feat-123" },
      ],
      autoTrackProjects: false,
    };

    expect(findAllowedProject(config, "/tmp/worktrees/feat-123", worktree)).toEqual({
      displayName: "Worktree Override",
      path: "/tmp/worktrees/feat-123",
    });
  });

  it("upserts allowed projects by path", () => {
    const config = upsertAllowedProject(
      {
        allowedProjects: [{ displayName: "Old", path: "/tmp/project" }],
        autoTrackProjects: false,
      },
      { displayName: "New", path: "/tmp/project" },
    );

    expect(config.allowedProjects).toEqual([{ displayName: "New", path: "/tmp/project" }]);
  });

  it("uses folder basename or git worktree repo name as the default display name", () => {
    expect(defaultDisplayName("/tmp/clankerlog-cli")).toBe("clankerlog-cli");
    expect(
      defaultDisplayName("/tmp/worktrees/feat-123", {
        commonDir: "/tmp/clankerlog-cli/.git",
        repoName: "clankerlog-cli",
        repoRoot: "/tmp/clankerlog-cli",
        worktreeRoot: "/tmp/worktrees/feat-123",
      }),
    ).toBe("clankerlog-cli");
  });

  it("allows any project when auto tracking is enabled and uses worktree repo name", () => {
    const config: GlobalConfig = { allowedProjects: [], autoTrackProjects: true };
    const worktree: GitWorktreeInfo = {
      commonDir: "/tmp/clankerlog-cli/.git",
      repoName: "clankerlog-cli",
      repoRoot: "/tmp/clankerlog-cli",
      worktreeRoot: "/tmp/worktrees/feat-123",
    };

    expect(isProjectAllowed(config, "/tmp/project")).toBe(true);
    expect(findAllowedProject(config, "/tmp/project")).toBeUndefined();
    expect(resolveTrackedProject(config, "/tmp/worktrees/feat-123", undefined, worktree)).toEqual({
      displayName: "clankerlog-cli",
      path: "/tmp/clankerlog-cli",
    });
  });

  it("loads .clankerlog.json from the worktree first and falls back to the original repo root", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "clankerlog-project-cfg-"));
    const repoRoot = path.join(base, "original-repo");
    const worktreeRoot = path.join(base, "wt-branch");
    await mkdir(repoRoot, { recursive: true });
    await mkdir(worktreeRoot, { recursive: true });

    const worktree: GitWorktreeInfo = {
      commonDir: path.join(repoRoot, ".git"),
      repoName: "original-repo",
      repoRoot,
      worktreeRoot,
    };

    await writeFile(
      path.join(repoRoot, ".clankerlog.json"),
      JSON.stringify({ displayName: "Original Repo", stack: ["typescript"] }),
    );

    const inherited = await loadEffectiveProjectConfig(worktreeRoot, worktree);
    expect(inherited).toEqual({
      config: { displayName: "Original Repo", stack: ["typescript"] },
      configPath: path.join(repoRoot, ".clankerlog.json"),
      projectRoot: repoRoot,
    });

    await writeFile(
      path.join(worktreeRoot, ".clankerlog.json"),
      JSON.stringify({ displayName: "Worktree Local" }),
    );

    const local = await loadEffectiveProjectConfig(worktreeRoot, worktree);
    expect(local).toEqual({
      config: { displayName: "Worktree Local", stack: [] },
      configPath: path.join(worktreeRoot, ".clankerlog.json"),
      projectRoot: worktreeRoot,
    });
  });
});
