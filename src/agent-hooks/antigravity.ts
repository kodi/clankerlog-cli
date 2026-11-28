import type { Command } from "commander";
import { z } from "zod";
import { createRuntime, type CliRuntime } from "../runtime.js";
import { registerConfigAgentHooksCommands, type HooksCommandGroups } from "./config-agent-hooks.js";
import { type HookRuntimeOptions, parseJsonHookInput, sendHookPing } from "./runtime-shared.js";

const skippedTerminationReasons = new Set(["ERROR", "USER_CANCELED"]);

const antigravityStopInputSchema = z.looseObject({
  continuationActive: z.boolean().optional(),
  conversationId: z.string().trim().min(1),
  cwd: z.string().trim().min(1).optional(),
  error: z.string().optional(),
  hookEventName: z.literal("Stop").optional(),
  modelName: z.string().trim().min(1).max(200).optional(),
  terminationReason: z.string().optional(),
  workspacePaths: z.array(z.string().trim().min(1)).optional(),
});

type AntigravityStopInput = z.infer<typeof antigravityStopInputSchema>;

export function registerAntigravityHookCommand(hook: Command): void {
  const antigravity = hook
    .command("antigravity")
    .description("Run Antigravity CLI (agy) hook integrations.");

  antigravity
    .command("stop")
    .description("Handle an Antigravity Stop hook payload from stdin.")
    .option("--dry-run", "Print the resolved clank payload without sending it")
    .action(async (options: HookRuntimeOptions, command: Command) => {
      await handleAntigravityStopHook(createRuntime(command), options);
    });
}

export function registerAntigravityHooksCommands(groups: HooksCommandGroups): void {
  registerConfigAgentHooksCommands(groups, {
    agent: "antigravity",
    installDescription: "Install the Antigravity CLI (agy) Stop hook.",
    statusDescription: "Inspect the Antigravity CLI (agy) Stop hook.",
    uninstallDescription: "Remove the Antigravity CLI (agy) Stop hook.",
  });
}

export async function handleAntigravityStopHook(
  runtime: CliRuntime,
  options: HookRuntimeOptions = {},
): Promise<void> {
  const input = await parseJsonHookInput(runtime, options, {
    schema: antigravityStopInputSchema,
    emptyPayloadError: "Antigravity Stop hook payload was empty.",
    invalidJsonError: "Antigravity Stop hook payload was not valid JSON.",
    invalidPayloadLabel: "Antigravity Stop hook payload was invalid",
    dryRunFallback: (runtime) => ({
      continuationActive: false,
      conversationId: "dry-run-conversation",
      cwd: runtime.cwd,
      error: "",
      hookEventName: "Stop",
      modelName: runtime.env.CLANKERLOG_MODEL ?? "dry-run-model",
      terminationReason: "NO_TOOL_CALL",
      workspacePaths: [runtime.cwd],
    }),
  });

  // Antigravity reads a JSON object from hook stdout; an empty object means "allow stop".
  if (!options.dryRun) {
    runtime.stdout.write("{}\n");
  }

  if (shouldSkip(input)) {
    return;
  }

  await sendHookPing(runtime, options, {
    agent: runtime.env.CLANKERLOG_AGENT ?? "antigravity",
    cwd: input.cwd ?? input.workspacePaths?.[0] ?? runtime.cwd,
    model: runtime.env.CLANKERLOG_MODEL ?? input.modelName,
  });
}

function shouldSkip(input: AntigravityStopInput): boolean {
  // A continuation requested by another Stop hook belongs to a turn that already clanked.
  if (input.continuationActive) {
    return true;
  }

  if (input.error?.trim()) {
    return true;
  }

  return skippedTerminationReasons.has(input.terminationReason ?? "");
}
