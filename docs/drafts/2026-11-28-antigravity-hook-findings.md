# Antigravity CLI Hook Findings

Date: 2026-11-28

## Summary

**Verdict: supported.**

The Antigravity CLI (`agy`, v1.5.18 on `mac-studio`) has a lifecycle hook
system with shell `command` handlers configured in `hooks.json`. Its `Stop`
event fires at the end of each turn. The payload on stdin has the conversation
id, the agent's `cwd`, workspace paths, and the real model name. That is all
ClankerLog needs, so the integration is a plain config-file transform, like
Cursor and Topchester:

```txt
agy Stop hook (~/.gemini/config/hooks.json) -> clankerlog hook antigravity stop -> ingest
```

## Sources Checked

- Local binary: `~/.local/bin/agy` (Go, ~229 MB), `agy --version` → `1.5.18`.
- `agy --help`, `agy plugin --help`, `agy models`.
- `agy changelog`: release notes that mention `hooks.json`, `Stop`,
  `PostInvocation`, `hookEventName`, `cwd`, `lastUserInput`, and
  `continuation_active`, plus the move of `/hooks` writes from
  `~/.gemini/antigravity-cli/hooks.json` to the shared
  `~/.gemini/config/hooks.json`.
- Embedded docs: the binary ships a full "Lifecycle Hooks (`hooks.json`)"
  reference. It is readable with `strings ~/.local/bin/agy` (search for
  `Lifecycle Hooks`).
- Local config dirs: `~/.gemini/config/` (shared settings, `mcp_config.json`),
  `~/.gemini/antigravity-cli/` (CLI state: `brain/`, `conversations/`, `log/`,
  `settings.json`), `~/.gemini/antigravity/` (Antigravity 2.0 app), and
  `~/.antigravity/` (IDE extensions).
- Live capture: I temporarily installed a global hook that appended stdin to a
  file, then ran `agy -p` twice with the default model and with
  `--model gemini-4-carbon-low`. I removed the hook afterwards.

I didn't find public web docs for the CLI hook format. The embedded reference
and the changelog are the authoritative sources.

## How Hooks Work

Hook config locations:

| Scope     | Path                             |
| :-------- | :------------------------------- |
| Global    | `~/.gemini/config/hooks.json`    |
| Workspace | `<workspace>/.agents/hooks.json` |
| Plugin    | `hooks.json` at a plugin's root  |

Hooks with the same event from all sources are merged and run one after
another. The `/hooks` TUI command and `agy -p "/hooks"` list the active hooks.

File format: the top-level keys are **hook names**, and each maps to an event
config. Tool events (`PreToolUse` and `PostToolUse`) use grouped
`{ matcher, hooks: [...] }` entries. All other events take a flat list of
handlers:

```json
{
  "clankerlog": {
    "Stop": [{ "type": "command", "command": "clankerlog hook antigravity stop", "timeout": 10 }]
  }
}
```

- `enabled: false` on a named hook disables all of its handlers.
- Handler fields: `type` (only `"command"`), `command` (run via `sh -c`, with
  `~` expanded), and `timeout` (seconds, default 30). The working directory is
  the folder that holds `hooks.json`.
- Hooks run synchronously and block the agent loop.
- Hooks read JSON on stdin and must print a JSON object on stdout.

Events:

| Event            | Fires                              | Use for ClankerLog        |
| :--------------- | :--------------------------------- | :------------------------ |
| `SessionStart`   | Once per new conversation          | No (not a completed turn) |
| `PreInvocation`  | Before each model call             | No (many per turn)        |
| `PostInvocation` | After each round of tool calls     | No (many per turn)        |
| `PreToolUse`     | Before a tool runs                 | No                        |
| `PostToolUse`    | After a tool runs                  | No                        |
| `Stop`           | When the execution loop terminates | **Yes**, once per turn    |

Common fields sent to every hook: `conversationId`, `workspacePaths`,
`transcriptPath`, `artifactDirectoryPath`, `modelName`, `lastUserInput`,
`hookEventName`, and `cwd`.

Stop-specific fields: `executionNum`, `terminationReason` (`NO_TOOL_CALL`,
`MAX_INVOCATIONS`, `ERROR`, `USER_CANCELED`, …), `error`, `fullyIdle`, and
`continuationActive`. Stop output is `{ "decision": "continue", "reason": … }`
to keep the agent running. Any other value, including `{}`, lets it stop.

A real captured Stop payload:

```json
{
  "artifactDirectoryPath": "~/.gemini/antigravity-cli/brain/7127946a-…",
  "continuationActive": false,
  "conversationId": "7127946a-a8c6-407a-b495-a01fe34990d0",
  "cwd": "/…/scratchpad/agyws",
  "error": "",
  "executionNum": 0,
  "fullyIdle": true,
  "hookEventName": "Stop",
  "lastUserInput": "Reply with just ok",
  "modelName": "gemini-4-carbon-low",
  "terminationReason": "NO_TOOL_CALL",
  "transcriptPath": "~/.gemini/antigravity-cli/brain/7127946a-…/.system_generated/logs/transcript_full.jsonl",
  "workspacePaths": ["/…/scratchpad/agyws"]
}
```

`modelName` holds the actual model id (for example `gemini-4-neon-high` for the
default run). A changelog entry also fixed hooks getting a placeholder model
name for custom models.

## Detection

- `agy` executable on `PATH`.
- `~/.gemini/antigravity-cli/` directory. I didn't use `~/.gemini/` itself,
  because Gemini CLI shares it.

## Implementation Notes

- `clankerlog integrations install|status|uninstall antigravity` manages a named
  `clankerlog` hook in `~/.gemini/config/hooks.json`. It leaves other named
  hooks alone, re-enables a disabled `clankerlog` entry on install, and deletes
  the entry when uninstalling empties it.
- `clankerlog setup` lists `antigravity` and installs it when detected.
- `clankerlog hook antigravity stop` always prints `{}`. It skips
  `ERROR`/`USER_CANCELED` terminations, non-empty `error`, and
  `continuationActive: true`, which avoids double-counting when another Stop
  hook forces a continuation.
- `doctor` doesn't check per-agent integrations for any agent today, so I
  didn't add Antigravity there.

## Follow-ups

- Antigravity model ids carry an effort suffix (`gemini-4-neon-high`,
  `gemini-4-carbon-low`). `src/model.ts` doesn't strip that dash-suffix form
  yet. Decide whether backend model normalization should fold these into
  `gemini-4-neon` and similar ids.
- Plugin packaging (`agy plugin install`) would be another way to distribute
  the hook. The global `hooks.json` is simpler and matches the other
  config-file integrations.
