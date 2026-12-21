import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

export interface GitWorktreeInfo {
  readonly commonDir: string;
  readonly repoName: string;
  readonly repoRoot: string;
  readonly worktreeRoot: string;
}

const gitdirPrefix = "gitdir:";

export async function detectGitWorktree(startPath: string): Promise<GitWorktreeInfo | undefined> {
  const startDir = await resolveRealpathOrUndefined(startPath);
  if (!startDir) {
    return undefined;
  }

  const dotGit = await findNearestDotGit(startDir);
  if (!dotGit || !dotGit.isFile) {
    return undefined;
  }

  const gitDirRaw = await readGitdirPointer(dotGit.dotGitPath);
  if (!gitDirRaw) {
    return undefined;
  }

  const gitDir = await resolveDirectoryRealpath(path.resolve(dotGit.dir, gitDirRaw));
  if (!gitDir) {
    return undefined;
  }

  const commonDirRaw = await readTrimmedFile(path.join(gitDir, "commondir"));
  if (!commonDirRaw) {
    return undefined;
  }

  const commonDir = await resolveDirectoryRealpath(path.resolve(gitDir, commonDirRaw));
  if (!commonDir || commonDir === gitDir) {
    return undefined;
  }

  const { repoName, repoRoot } = deriveRepoFromCommonDir(commonDir);

  return {
    commonDir,
    repoName,
    repoRoot,
    worktreeRoot: dotGit.dir,
  };
}

async function findNearestDotGit(
  startDir: string,
): Promise<
  { readonly dir: string; readonly dotGitPath: string; readonly isFile: boolean } | undefined
> {
  let current = startDir;

  while (true) {
    const candidate = path.join(current, ".git");
    const entry = await statOrUndefined(candidate);

    if (entry) {
      return {
        dir: current,
        dotGitPath: candidate,
        isFile: entry.isFile(),
      };
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }

    current = parent;
  }
}

async function readGitdirPointer(dotGitPath: string): Promise<string | undefined> {
  const content = await readTrimmedFile(dotGitPath);
  if (!content) {
    return undefined;
  }

  const firstLine = content.split(/\r?\n/u, 1)[0]?.trim() ?? "";
  if (!firstLine.startsWith(gitdirPrefix)) {
    return undefined;
  }

  const target = firstLine.slice(gitdirPrefix.length).trim();
  return target.length > 0 ? target : undefined;
}

function deriveRepoFromCommonDir(commonDir: string): {
  readonly repoName: string;
  readonly repoRoot: string;
} {
  const base = path.basename(commonDir);

  if (base === ".git" || base === ".bare") {
    const repoRoot = path.dirname(commonDir);
    return {
      repoName: path.basename(repoRoot) || "project",
      repoRoot,
    };
  }

  const stripped = base.endsWith(".git") && base.length > 4 ? base.slice(0, -4) : base;
  return {
    repoName: stripped || "project",
    repoRoot: commonDir,
  };
}

async function resolveDirectoryRealpath(targetPath: string): Promise<string | undefined> {
  const resolved = await resolveRealpathOrUndefined(targetPath);
  if (!resolved) {
    return undefined;
  }

  const entry = await statOrUndefined(resolved);
  return entry?.isDirectory() ? resolved : undefined;
}

async function resolveRealpathOrUndefined(targetPath: string): Promise<string | undefined> {
  try {
    return await realpath(targetPath);
  } catch {
    return undefined;
  }
}

async function statOrUndefined(targetPath: string) {
  try {
    return await stat(targetPath);
  } catch {
    return undefined;
  }
}

async function readTrimmedFile(filePath: string): Promise<string | undefined> {
  try {
    const raw = await readFile(filePath, "utf8");
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}
