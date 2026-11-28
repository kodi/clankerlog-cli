import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram } from "../../src/cli.js";
import { handleAntigravityStopHook } from "../../src/commands/hook.js";
import { saveGlobalConfig } from "../../src/config.js";
import {
  getHookStatus,
  installHookConfig,
  planInstallHook,
  planUninstallHook,
  resolveHookConfigPath,
} from "../../src/hook-config.js";
import { discoverSetupAgents } from "../../src/setup.js";
import { createMemoryRuntime } from "../helpers.js";

const originalFetch = globalThis.fetch;
const originalStdin = Object.getOwnPropertyDescriptor(process, "stdin");

const expectedHook = {
  type: "command",
  command: "clankerlog hook antigravity stop",
  timeout: 10,
};

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalStdin) {
    Object.defineProperty(process, "stdin", originalStdin);
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("antigravity hook config transforms", () => {
  it("resolves the global Antigravity hooks.json path", () => {
    expect(resolveHookConfigPath("antigravity", { homeDirectory: "/home/test" })).toBe(
      path.join("/home/test", ".gemini", "config", "hooks.json"),
    );
  });

  it("installs a named clankerlog hook with a flat Stop handler", () => {
    const plan = planInstallHook({}, "antigravity");

    expect(plan.changed).toBe(true);
    expect(plan.command).toBe("clankerlog hook antigravity stop");
    expect(plan.config).toEqual({ clankerlog: { Stop: [expectedHook] } });
  });

  it("is idempotent and reports status", () => {
    const installed = planInstallHook({}, "antigravity").config;

    expect(planInstallHook(installed, "antigravity").changed).toBe(false);
    expect(getHookStatus(installed, "antigravity")).toMatchObject({
      installed: true,
      commandMatchesExpected: true,
    });
  });

  it("re-enables a disabled clankerlog hook on install", () => {
    const plan = planInstallHook(
      { clankerlog: { enabled: false, Stop: [expectedHook] } },
      "antigravity",
    );

    expect(plan.changed).toBe(true);
    expect(plan.config).toEqual({ clankerlog: { Stop: [expectedHook] } });
  });

  it("removes only ClankerLog handlers and preserves neighboring hooks", () => {
    const neighbor = {
      "lint-checker": {
        PostToolUse: [{ matcher: "run_command", hooks: [{ command: "./lint.sh" }] }],
      },
      reminder: { Stop: [{ type: "command", command: "./remind.sh" }] },
    };
    const installed = planInstallHook(neighbor, "antigravity");
    expect(installed.config).toEqual({ ...neighbor, clankerlog: { Stop: [expectedHook] } });

    const plan = planUninstallHook(installed.config, "antigravity");

    expect(plan.changed).toBe(true);
    expect(plan.config).toEqual(neighbor);
    expect(planUninstallHook(plan.config, "antigravity").changed).toBe(false);
  });

  it("rejects malformed named hooks", () => {
    expect(() => planInstallHook({ broken: { Stop: "nope" } }, "antigravity")).toThrow(
      "`broken.Stop` must be an array",
    );
  });

  it("writes the hooks.json file and keeps existing hooks", async () => {
    const root = await makeTempDir();
    const configPath = path.join(root, ".gemini", "config", "hooks.json");
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(
      configPath,
      JSON.stringify({ reminder: { PreInvocation: [{ command: "x" }] } }),
    );

    const plan = await installHookConfig("antigravity", { configPath });

    expect(plan.changed).toBe(true);
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({
      reminder: { PreInvocation: [{ command: "x" }] },
      clankerlog: { Stop: [expectedHook] },
    });
  });

  it("wires install, status, and uninstall through Commander", async () => {
    const root = await makeTempDir();
    const configPath = path.join(root, ".gemini", "config", "hooks.json");
    const stdout = captureStdout();
    const run = async (action: string) => {
      const program = buildProgram();
      program.exitOverride();
      await program.parseAsync([
        "node",
        "clankerlog",
        "integrations",
        action,
        "antigravity",
        "--hook-config",
        configPath,
      ]);
    };

    await run("install");
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({
      clankerlog: { Stop: [expectedHook] },
    });
    await run("status");
    await run("uninstall");

    expect(stdout.text()).toContain("Action: installed ClankerLog Antigravity Stop hook.");
    expect(stdout.text()).toContain("Status: ClankerLog Antigravity Stop hook is installed.");
    expect(stdout.text()).toContain("Action: removed ClankerLog Antigravity Stop hook.");
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({});
  });
});

describe("antigravity setup discovery", () => {
  it("detects the agy executable on PATH", async () => {
    const root = await makeTempDir();
    const bin = path.join(root, "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(bin, "agy"), "#!/bin/sh\n", { mode: 0o755 });

    const discoveries = await discoverSetupAgents({ homeDirectory: root, pathEnv: bin });

    expect(discoveries.find((entry) => entry.agent === "antigravity")).toMatchObject({
      detected: true,
      signal: "PATH executable",
      status: "hook not installed",
    });
  });

  it("detects the antigravity-cli config directory but not a bare ~/.gemini", async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, ".gemini", "config"), { recursive: true });

    const before = await discoverSetupAgents({ homeDirectory: root, pathEnv: "" });
    expect(before.find((entry) => entry.agent === "antigravity")?.detected).toBe(false);

    await mkdir(path.join(root, ".gemini", "antigravity-cli"), { recursive: true });
    const after = await discoverSetupAgents({ homeDirectory: root, pathEnv: "" });
    expect(after.find((entry) => entry.agent === "antigravity")).toMatchObject({
      detected: true,
      signal: "config directory",
    });
  });
});

describe("antigravity stop hook", () => {
  it("sends one clank with agent and model from the agy Stop payload", async () => {
    const { configPath, fetchMock, projectPath } = await setupAllowedProject();
    const runtime = createMemoryRuntime({
      configPath,
      cwd: await makeTempDir(),
      stdin: JSON.stringify(antigravityStopPayload({ cwd: projectPath })),
    });

    await handleAntigravityStopHook(runtime);

    expect(runtime.stdoutText()).toBe("{}\n");
    expect(fetchMock).toHaveBeenCalledOnce();
    const body = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body));
    expect(body).toMatchObject({
      agent: "antigravity",
      model: "gemini-4-neon-high",
      project: { display_name: "Antigravity Hook Project" },
      type: "clank",
    });
    expect(JSON.stringify(body)).not.toContain("do not collect me");
  });

  it("falls back to workspacePaths when cwd is missing", async () => {
    const { configPath, fetchMock, projectPath } = await setupAllowedProject();
    const { cwd: _cwd, ...payload } = antigravityStopPayload({ cwd: projectPath });
    const runtime = createMemoryRuntime({
      configPath,
      cwd: await makeTempDir(),
      stdin: JSON.stringify(payload),
    });

    await handleAntigravityStopHook(runtime);

    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    ["errored turns", { terminationReason: "ERROR", error: "boom" }],
    ["canceled turns", { terminationReason: "USER_CANCELED" }],
    ["Stop-hook continuations", { continuationActive: true, executionNum: 1 }],
  ])("ignores %s", async (_label, overrides) => {
    const { configPath, fetchMock, projectPath } = await setupAllowedProject();
    const runtime = createMemoryRuntime({
      configPath,
      cwd: projectPath,
      stdin: JSON.stringify({ ...antigravityStopPayload({ cwd: projectPath }), ...overrides }),
    });

    await handleAntigravityStopHook(runtime);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(runtime.stdoutText()).toBe("{}\n");
    expect(runtime.stderrText()).toBe("");
  });

  it("prints the resolved payload in dry-run mode", async () => {
    const { configPath, fetchMock, projectPath } = await setupAllowedProject();
    const runtime = createMemoryRuntime({
      configPath,
      cwd: projectPath,
      stdin: JSON.stringify(antigravityStopPayload({ cwd: projectPath })),
    });

    await handleAntigravityStopHook(runtime, { dryRun: true });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(runtime.stdoutText()).toContain('"agent": "antigravity"');
    expect(runtime.stdoutText()).toContain('"model": "gemini-4-neon-high"');
  });

  it("wires the hook antigravity stop CLI command through Commander", async () => {
    const root = await makeTempDir();
    await writeFile(path.join(root, "package.json"), "{}");
    const projectPath = await realpath(root);
    const configHome = path.join(root, "xdg-config");
    const configPath = path.join(configHome, "clankerlog", "config.json");
    const fetchMock = mockFetch();
    vi.stubEnv("XDG_CONFIG_HOME", configHome);
    Object.defineProperty(process, "stdin", {
      configurable: true,
      value: Readable.from([JSON.stringify(antigravityStopPayload({ cwd: projectPath }))]),
    });
    captureStdout();
    await saveGlobalConfig(configPath, {
      allowedProjects: [{ displayName: "Antigravity Hook Project", path: projectPath }],
      apiKey: "clk_live_hook_secret",
      endpoint: "https://ingest.dev.clankerlog.ai/v1/clanks",
    });

    const program = buildProgram();
    program.exitOverride();
    await program.parseAsync(["node", "clankerlog", "hook", "antigravity", "stop"]);

    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

// Shape captured from a real `agy -p` run (agy 1.5.18).
function antigravityStopPayload(options: { cwd: string }) {
  return {
    artifactDirectoryPath: "/home/test/.gemini/antigravity-cli/brain/conv-1",
    continuationActive: false,
    conversationId: "cd3e3a2a-1c75-49ae-a81c-3acbab31b9b9",
    cwd: options.cwd,
    error: "",
    executionNum: 0,
    fullyIdle: true,
    hookEventName: "Stop",
    lastUserInput: "do not collect me",
    modelName: "gemini-4-neon-high",
    terminationReason: "NO_TOOL_CALL",
    transcriptPath: "/home/test/.gemini/antigravity-cli/brain/conv-1/transcript_full.jsonl",
    workspacePaths: [options.cwd],
  };
}

async function setupAllowedProject() {
  const root = await makeTempDir();
  await writeFile(path.join(root, "package.json"), "{}");
  const projectPath = await realpath(root);
  const configPath = path.join(root, "global", "config.json");
  const fetchMock = mockFetch();
  await saveGlobalConfig(configPath, {
    allowedProjects: [{ displayName: "Antigravity Hook Project", path: projectPath }],
    apiKey: "clk_live_hook_secret",
    endpoint: "https://ingest.dev.clankerlog.ai/v1/clanks",
  });
  return { configPath, fetchMock, projectPath };
}

function mockFetch() {
  const fetchMock = vi.fn<typeof fetch>(
    async () => new Response(JSON.stringify({ id: "clank_hook", ok: true }), { status: 202 }),
  );
  globalThis.fetch = fetchMock as typeof fetch;
  return fetchMock;
}

function captureStdout() {
  const chunks: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    chunks.push(chunk.toString());
    return true;
  });
  return { text: () => chunks.join("") };
}

async function makeTempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "clankerlog-antigravity-"));
}
