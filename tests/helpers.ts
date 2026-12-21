import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import type { CliRuntime } from "../src/runtime.js";

const execFileAsync = promisify(execFile);

export interface LinkedWorktreeFixture {
  readonly baseDir: string;
  readonly repoPath: string;
  readonly worktreePath: string;
}

export async function createLinkedWorktreeFixture(
  options: {
    readonly repoName?: string;
    readonly worktreeName?: string;
  } = {},
): Promise<LinkedWorktreeFixture> {
  const baseDir = await mkdtemp(path.join(tmpdir(), "clankerlog-wt-fixture-"));
  const repoDir = path.join(baseDir, options.repoName ?? "original-repo");
  const worktreeDir = path.join(baseDir, options.worktreeName ?? "wt-feature-branch");

  await mkdir(repoDir, { recursive: true });
  await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  await writeFile(path.join(repoDir, "package.json"), "{}");
  await execFileAsync("git", ["add", "package.json"], { cwd: repoDir });
  await execFileAsync("git", ["commit", "-m", "initial commit"], { cwd: repoDir });
  await execFileAsync("git", ["worktree", "add", "-b", "feat/worktree", worktreeDir], {
    cwd: repoDir,
  });

  return {
    baseDir: await realpath(baseDir),
    repoPath: await realpath(repoDir),
    worktreePath: await realpath(worktreeDir),
  };
}

export interface MemoryRuntime extends CliRuntime {
  readonly stderrText: () => string;
  readonly stdoutText: () => string;
}

export function createMemoryRuntime(options: {
  configPath: string;
  cwd: string;
  env?: NodeJS.ProcessEnv | undefined;
  stdin?: string | undefined;
}): MemoryRuntime {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();

  return {
    configPath: options.configPath,
    cwd: options.cwd,
    env: options.env ?? {},
    stderr,
    stderrText: () => stderr.text(),
    stdin: Readable.from(options.stdin ? [options.stdin] : []),
    stdout,
    stdoutText: () => stdout.text(),
  };
}

class CaptureStream extends Writable {
  readonly #chunks: string[] = [];

  _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.#chunks.push(chunk.toString());
    callback();
  }

  text(): string {
    return this.#chunks.join("");
  }
}
