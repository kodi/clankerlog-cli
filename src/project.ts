import { realpath } from "node:fs/promises";
import path from "node:path";
import { loadProjectConfig, resolveProjectConfigPath } from "./config.js";
import type { GitWorktreeInfo } from "./git-worktree.js";
import type { AllowedProject, GlobalConfig, ProjectConfig } from "./schemas.js";

export interface EffectiveProjectConfig {
  readonly config: ProjectConfig;
  readonly configPath: string;
  readonly projectRoot: string;
}

export async function resolveProjectPath(cwd: string): Promise<string> {
  return realpath(cwd);
}

export function findAllowedProject(
  config: GlobalConfig,
  projectPath: string,
  worktree?: GitWorktreeInfo | undefined,
): AllowedProject | undefined {
  const exactMatch = config.allowedProjects.find((project) => project.path === projectPath);
  if (exactMatch) {
    return exactMatch;
  }

  if (worktree) {
    if (worktree.worktreeRoot !== projectPath) {
      const worktreeMatch = config.allowedProjects.find(
        (project) => project.path === worktree.worktreeRoot,
      );
      if (worktreeMatch) {
        return worktreeMatch;
      }
    }

    if (worktree.repoRoot !== projectPath && worktree.repoRoot !== worktree.worktreeRoot) {
      return config.allowedProjects.find((project) => project.path === worktree.repoRoot);
    }
  }

  return undefined;
}

export function resolveTrackedProject(
  config: GlobalConfig,
  projectPath: string,
  projectConfig?: ProjectConfig | undefined,
  worktree?: GitWorktreeInfo | undefined,
): AllowedProject | undefined {
  const allowedProject = findAllowedProject(config, projectPath, worktree);
  if (allowedProject) {
    return allowedProject;
  }

  if (!config.autoTrackProjects) {
    return undefined;
  }

  return {
    displayName: projectConfig?.displayName ?? defaultDisplayName(projectPath, worktree),
    path: worktree?.repoRoot ?? projectPath,
  };
}

export function isProjectAllowed(
  config: GlobalConfig,
  projectPath: string,
  worktree?: GitWorktreeInfo | undefined,
): boolean {
  return resolveTrackedProject(config, projectPath, undefined, worktree) !== undefined;
}

export function defaultDisplayName(
  projectPath: string,
  worktree?: GitWorktreeInfo | undefined,
): string {
  return worktree?.repoName || path.basename(projectPath) || "project";
}

export async function loadEffectiveProjectConfig(
  projectPath: string,
  worktree?: GitWorktreeInfo | undefined,
): Promise<EffectiveProjectConfig | undefined> {
  for (const root of projectConfigSearchRoots(projectPath, worktree)) {
    const config = await loadProjectConfig(root);
    if (config) {
      return {
        config,
        configPath: resolveProjectConfigPath(root),
        projectRoot: root,
      };
    }
  }

  return undefined;
}

function projectConfigSearchRoots(
  projectPath: string,
  worktree?: GitWorktreeInfo | undefined,
): string[] {
  const roots = [projectPath];

  if (worktree) {
    if (!roots.includes(worktree.worktreeRoot)) {
      roots.push(worktree.worktreeRoot);
    }

    if (!roots.includes(worktree.repoRoot)) {
      roots.push(worktree.repoRoot);
    }
  }

  return roots;
}

export function upsertAllowedProject(config: GlobalConfig, project: AllowedProject): GlobalConfig {
  const nextProjects = config.allowedProjects.filter(
    (allowedProject) => allowedProject.path !== project.path,
  );

  return {
    ...config,
    allowedProjects: [...nextProjects, project],
  };
}
