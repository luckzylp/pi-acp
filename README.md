# pi-acp

ACP ([Agent Client Protocol](https://agentclientprotocol.com/overview/introduction)) adapter for [`pi`](https://github.com/earendil-works/pi) coding agent (fka shitty coding agent).

`pi-acp` communicates **ACP JSON-RPC 2.0 over stdio** to an ACP client (e.g. Zed editor) and spawns `pi --mode rpc`, bridging requests/events between the two.

## Status

This is an MVP-style adapter intended to be useful today and easy to iterate on. Some ACP features may be not implemented or are not supported (see [Limitations](#limitations)). Development is centered around [Zed](https://zed.dev) editor support, other clients may have varying levels of compatibility.

Expect some minor breaking changes.

## Features

- Speaks ACP v1 and the draft v2 on the same stdio connection
  - The router reads the first `initialize` and serves v1 or v2 from one process
  - v2 reuses the v1 session core through a translation layer: `auth/login`/`auth/logout`, `configId` config options, `messageId` acceptance receipts, `state_update` running/idle transitions, `plan_update`, and v2 tool-call content (diffs as change sets)
- Streams assistant output as ACP `agent_message_chunk` and reasoning as `agent_thought_chunk`
  - Chunks of one assistant message share a `messageId`, so clients can start a new message when it changes
- Maps pi tool execution to ACP `tool_call` / `tool_call_update`
  - Tool call locations are surfaced when available for ACP clients that support opening the referenced file/context
  - Relative file paths from pi are resolved against the session cwd before being emitted as ACP tool locations, which enables follow-along features in clients like Zed
  - For `edit`, `pi-acp` attempts to infer a 1-based line number from a unique `oldText` match in the pre-edit file snapshot and includes it in the emitted tool location when possible
  - For `edit`, `pi-acp` snapshots the file before the tool runs and emits an ACP **structured diff** (`oldText`/`newText`) on completion when possible
- Session persistence
  - pi stores its own sessions in `~/.pi/agent/sessions/...`
  - `pi-acp` stores a small mapping file at `~/.pi/pi-acp/session-map.json` so `session/load` can reattach to a previous pi session file
- Session lifecycle
  - `session/load` replays history, `session/resume` reattaches without replaying it
  - `session/fork` clones the active branch through pi's `clone` RPC and returns the new session id
  - `session/close` stops the pi subprocess; a closed session then answers `-32002` until it is loaded or resumed again
  - `session/list` and `session/delete` map to pi's session files
- Session configuration
  - The model selector is one ACP `model` config option grouped by provider: each group is labelled with the pi provider id and lists that provider's models by their own display name (falling back to the model id when pi has no name for that model). Options stay grouped even with a single provider, so the provider header is always shown
  - Option values stay `provider/modelId`, so the same model id served by two providers stays distinct, and a selection is sent back as `session/set_config_option`
  - When pi reports no active model, the first advertised model is shown as the selected value
- Plan updates
  - A bundled `todo` tool lets the model publish a checklist; `pi-acp` translates its arguments into ACP `plan` updates instead of rendering a tool call
  - Disable the tool with `PI_ACP_PLAN_TOOL=0`
- Multi-workspace support (`sessionCapabilities.additionalDirectories`)
  - ACP clients can pass additional workspace roots on `session/new` / `session/load` (e.g. Zed multi-root workspaces)
  - `cwd` stays the primary working directory; the additional roots are communicated to pi via `--append-system-prompt`, since pi has no native multi-root workspace concept
- Slash commands
  - Loads file-based slash commands compatible with pi’s conventions
  - Adds a small set of built-in commands for headless/editor usage
  - Supports skill commands (if enabled in pi settings, they appear as `$skill-name` in the ACP client)
- Context window usage
  - Reports pi's real context occupancy (`get_session_stats` → `contextUsage`) to the client as ACP `usage_update` after each turn, on `session/new` and `session/load`, and after a model switch
  - Requires a pi version whose `get_session_stats` response includes `contextUsage`; otherwise no usage is reported
  - Right after compaction pi may not have a trustworthy token count yet, so the client keeps the previous value until the next model response
- Thread titles
  - A new session is named from its first prompt right away, so the thread is never unnamed while the first turn runs
  - When the first turn ends, `pi-acp` asks for one title using the first prompt plus that turn's answer, so a vague first prompt ("look at this project") can be sharpened by what the agent found
  - The request is one small throwaway `pi --print` run (no session, tools, extensions, MCP servers or context files) with the session's current model; the prompt is capped at 800 UTF-8 bytes and the answer at 300 characters
  - It is one attempt per session: a failed or empty generation keeps the persisted placeholder and is not retried. A cancelled or failed first turn falls back to the prompt alone
  - Titles follow the user's language and target 28 characters: the prompt asks for 2-6 words or the equivalent; the adapter strips `Title:` labels, markdown and leading filler ("Please", "Help me", "请", "帮我"), trims dangling connectors, and fits the result into a hard 36-character cap at a clause or space boundary — a title that cannot be fitted without cutting a word is rejected rather than returned as a fragment
  - An explicit rename always wins: `/name`, a title restored by `session/load`, or a name set by pi (TUI, extension) disables generation for that session and aborts an in-flight request
  - Disable it entirely with `PI_ACP_AUTO_TITLE=0` (the first-prompt name is kept)
- MCP servers from the ACP client
  - `mcpServers` passed to `session/new` / `session/load` (stdio and streamable HTTP) are registered with pi for that session through a generated extension, so pi connects them and exposes their tools as `mcp__<server>__<tool>`
  - Requires a pi build that supports `registerMcpServer` (pi 1.6+); on older builds the servers are ignored with a message on pi's stderr
  - Legacy SSE transports and ACP-proxied servers have no pi equivalent and are skipped; `session/new` reports both registered and skipped servers in `_meta.piAcp.mcp`
- Skills are loaded by pi directly and are available in ACP sessions
- Quiet sessions: the transcript starts empty, like other ACP agents. The optional "startup info" block (pi version, context, skills, prompts, extensions — similar to `pi` in the terminal) is opt-in via `PI_ACP_STARTUP_INFO=full`; `PI_ACP_STARTUP_INFO=notice` limits it to the "New version available" notice. `quietStartup: true` in pi settings (`~/.pi/agent/settings.json` or `<project>/.pi/settings.json`) forces it off.
- (Zed) Session history is supported in Zed starting with [`v0.225.0`](https://zed.dev/releases/preview/0.225.0). Session loading / history maps to pi's session files. Sessions can be resumed both in `pi` and in the ACP client.

## Prerequisites

Make sure pi is installed

```bash
npm install -g @earendil-works/pi-coding-agent
```

- Node.js 22+ (only for the npm channel; the prebuilt binary embeds its own runtime)
- `pi` v0.81.0+ installed and available on your `PATH` (the adapter runs the `pi` executable)
- Configure `pi` separately for your model providers/API keys

## Install

### Add pi-acp to your ACP client, e.g. [Zed](https://zed.dev/docs/agents/external-agents/)

Two channels are supported: a **prebuilt binary** (no Node.js, npm or `node_modules` needed) and
**npm from this repository's GitHub source**.

#### Prebuilt binary (recommended)

A self-contained executable with the Bun runtime embedded. Nothing is built on your machine and no
dependencies are installed.

Linux and macOS:

```bash
curl -fsSL https://raw.githubusercontent.com/luckzylp/pi-acp/main/scripts/install.sh | bash
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/luckzylp/pi-acp/main/scripts/install.ps1 | iex
```

Default install locations follow each platform's convention:

| Platform | Directory                                                       |
| -------- | --------------------------------------------------------------- |
| Linux    | `~/.local/bin`                                                  |
| macOS    | `/usr/local/bin` when writable, otherwise `~/.local/bin`        |
| Windows  | `%LOCALAPPDATA%\Programs\pi-acp\bin` (added to the user `PATH`) |

Pin a release with `--version 0.4.0` (`-Version 0.4.0` on Windows), or choose a directory with
`--dir` (`-Dir`). Both scripts also accept `PI_ACP_VERSION` and `PI_ACP_INSTALL_DIR`.

Then point Zed at the installed binary:

```json
  "agent_servers": {
    "pi": {
      "type": "custom",
      "command": "pi-acp",
      "args": [],
      "env": {}
    }
  }
```

Use the absolute path (`~/.local/bin/pi-acp`, `%LOCALAPPDATA%\Programs\pi-acp\bin\pi-acp.exe`)
if the install directory is not on the `PATH` your client sees.

The release binaries are unsigned: on macOS, Gatekeeper may refuse the first run
(`xattr -d com.apple.quarantine ~/.local/bin/pi-acp` clears the quarantine flag), and on Windows
SmartScreen may ask for confirmation. To verify a download, run `pi-acp --version`.

#### npm from GitHub source

```bash
npm install -g github:luckzylp/pi-acp
# or pin a tag/commit
npm install -g github:luckzylp/pi-acp#<tag-or-sha>
```

Requirements: Node.js 22+, `pi` available on `PATH`, and git. To update later, run the same
command again (npm caches git installs, so add `--force` if it reports the package is current).

npm does not install devDependencies for a global git install, so there is no bundler to run
`prepare` there. The built `dist/index.js` is therefore committed and shipped as-is — nothing is
compiled on your machine.

Then point Zed at the installed entry point as a custom agent:

```json
  "agent_servers": {
    "pi": {
      "type": "custom",
      "command": "pi-acp",
      "args": [],
      "env": {}
    }
  }
```

If the global bin directory is not on the `PATH` Zed sees, use the entry point directly:

```json
  "agent_servers": {
    "pi": {
      "type": "custom",
      "command": "node",
      "args": ["/home/you/.npm-global/lib/node_modules/pi-acp/dist/index.js"],
      "env": {}
    }
  }
```

Find the path with `npm root -g`.

#### From a checkout

```bash
git clone https://github.com/luckzylp/pi-acp.git
cd pi-acp && npm install && npm run build
```

Point your ACP client to the built `dist/index.js`:

```json
  "agent_servers": {
    "pi": {
      "type": "custom",
      "command": "node",
      "args": ["/path/to/pi-acp/dist/index.js"],
      "env": {}
    }
  }
```

#### Using with `npx` (if the package is published to a registry)

```json
  "agent_servers": {
    "pi": {
      "type": "custom",
      "command": "npx",
      "args": ["-y", "pi-acp"],
      "env": {}
    }
  }
```

#### Global install from a registry

```bash
npm install -g pi-acp
```

```json
  "agent_servers": {
    "pi": {
      "type": "custom",
      "command": "pi-acp",
      "args": [],
      "env": {}
    }
  }
```

### CLI flags

The adapter normally runs as an ACP server on stdio, but a few flags are useful outside a client:

```bash
pi-acp                  # speak ACP over stdio (what an ACP client launches)
pi-acp --terminal-login # launch pi in this terminal for login/setup
pi-acp --version        # print the adapter version
pi-acp --help           # print usage
```

### Environment variables

- `PI_ACP_ENABLE_EMBEDDED_CONTEXT=false` stops advertising ACP `promptCapabilities.embeddedContext`.
- Default: unset means `true`. Embedded `resource` blocks are converted to plain-text prompt context either way.

- `PI_ACP_AUTO_TITLE=0` disables generated thread titles (`0`, `false`, `off`, `no` are all accepted).
- Default: unset means enabled. Sessions are then titled once from the first prompt and the first turn's answer.

- `PI_ACP_PI_COMMAND` overrides the `pi` executable. It is also used for the title request.
- `PI_ACP_PLAN_TOOL=0` disables the bundled `todo` tool (`0`, `false`, `off`, `no` are accepted). It is enabled by default and feeds ACP `plan` updates.

- `PI_ACP_STARTUP_INFO` controls the startup block emitted into a new session. Unset (default) emits
  nothing, so the transcript starts empty. `full` emits pi version, context, skills, prompts and
  extensions; `notice` emits only the "New version available" notice. `quietStartup: true` in pi
  settings forces it off regardless of this variable. The block is also returned as
  `_meta.piAcp.startupInfo` on `session/new` when enabled.

You can add the environment variable in the Zed settings with:

```json
  "agent_servers": {
    "pi": {
      "type": "custom",
      "command": "node",
      "args": ["/path/to/pi-acp/dist/index.js"],
      "env": {
          "PI_ACP_ENABLE_EMBEDDED_CONTEXT": "true",
      }
    }
  }
```

### Slash commands

`pi-acp` supports slash commands:

#### 1) File-based commands (aka prompts)

Loaded from:

- User commands: `~/.pi/agent/prompts/**/*.md`
- Project commands: `<cwd>/.pi/prompts/**/*.md`

#### 2) Built-in commands

- `/compact [instructions...]` – run pi compaction (optionally with custom instructions)
- `/autocompact on|off|toggle` – toggle automatic compaction
- `/export` – export the current session to HTML in the session `cwd`
- `/session` – show session stats (tokens/messages/cost/session file)
- `/status` – show adapter/protocol/model/thinking/context info without a model call, e.g.:

  ```
  Adapter: pi-acp 0.4.1
  ACP: v2
  Model: smitai/deepseek-flash
  Thinking: medium
  Permission: auto (pi runs tools without asking)
  Plan tool: on
  Subagents: off (not supported)
  Context: 26,624 / 1,000,000 tokens (3%)
  Session: 01a23b0b-...
  ```

- `/name <name>` – set session display name
- `/queue all|one-at-a-time` – set pi queue mode (unstable feature)
- `/changelog` – print the installed pi changelog (best-effort)
- `/steering` - maps to `pi` Steering Mode, get/set
- `/follow-up` - pats to `pi` Follow-up Mode, get/set

Other built-in commands:

- `/model` - not implemented (use the model selector UI in Zed)
- `/thinking` - maps to 'mode' selector in Zed
- `/clear` - not implemented (use ACP client 'new' command)

#### 3) Skill commands

Skills follow Codex's convention and use a `$` sigil, so they read differently from ordinary
slash commands in the client's command list:

- `$skill-name` – invoke a skill, optionally with arguments (`$code-review focus on auth`)
- Enable skill commands in pi settings (`enableSkillCommands`); they are listed as `$skill-name`
- The client-inserted form `/$skill-name` is accepted too. Both are translated back to pi's own
  `/skill:skill-name` before the prompt is sent, and only for skills pi actually exposes — a
  literal `$PATH` in a prompt is left untouched

**Note**: Slash commands provided by pi extensions are not currently supported.

## Authentication (Terminal Auth)

This agent supports **Terminal Auth**, so clients can launch pi in a terminal to complete login/setup.
In Zed, this will show an **Authenticate** banner that launches pi in a terminal.
Launch pi in a terminal for interactive login/setup:

```bash
pi-acp --terminal-login
```

Your ACP client can also invoke this automatically based on the agent's advertised `authMethods`.

## Development

```bash
npm install
npm run dev           # run from src via tsx
npm run build
npm run build:native  # single-file executable (needs Bun) → dist-native/
npm run lint
npm run test
```

`dist/index.js` is committed: a global git install gets no devDependencies, so there is no bundler
to build with. After changing `src/`, run `npm run build` and commit `dist/index.js` — CI fails when
the committed bundle is stale.

Release tags build the prebuilt binaries for every supported platform
(`.github/workflows/release-native.yml`) and attach them to the GitHub release; the install scripts
download from there.

Project layout:

- `src/acp/*` – ACP server + translation layer
- `src/pi-rpc/*` – pi subprocess wrapper (RPC protocol)

### ACP conformance (TCK)

`pi-acp` is checked against the official [ACP Test Compatibility Kit](https://github.com/agentclientprotocol/acp-tck). CI runs it against `scripts/fake-pi.mjs`, a deterministic RPC stand-in for `pi`, so conformance does not need model credentials:

```bash
npm run build
uvx --from "git+https://github.com/agentclientprotocol/acp-tck@v0.5.0" acp-tck \
  --agent-cwd "$PWD" \
  --agent-env "PI_ACP_PI_COMMAND=$PWD/scripts/fake-pi.sh" \
  --agent-env "PI_CODING_AGENT_DIR=/tmp/pi-agent" \
  --timeout 30 --test-timeout 60 \
  --report-json /tmp/tck-report.json \
  -- node "$PWD/dist/index.js"
node scripts/check-tck-report.mjs /tmp/tck-report.json
```

The v1 suite currently reports 91 passed, 59 skipped (capability-gated) and a `conformant` verdict.

For the draft v2 suite, add `--protocol-version 2`. v2 reports 147 passed, 89 skipped with every MANDATORY requirement passing; the remaining rows are capability-gated or cover areas pi does not model (background work, terminals, subagents, prompt suggestions, replay cursors), which CI deselects.

## Limitations

- No ACP filesystem delegation (`fs/*`) and no ACP terminal delegation (`terminal/*`). pi reads/writes and executes locally.
- No per-tool permission prompts: pi runs tools without asking, so `session/request_permission` is only used for pi extension UI dialogs.
- No subagent sessions, background tasks, or file-level rewind. `session/fork` clones a whole session; cursor-based forks are rejected.
- `logout` is a no-op and `auth.logout` is not advertised: pi keeps credentials in its own config and the adapter will not delete them.
- ACP v2 gaps: `session/resume` sends the current-state snapshot but never replays history (`replayFrom` cursors are rejected), and background work, terminals, subagents, prompt suggestions and `requires_action` states are not implemented.
- MCP servers are bridged per session (see Features). Servers configured in `~/.pi/agent/mcp.json` or `.pi/mcp.json` are still loaded by pi itself, independent of the ACP client.
- Additional workspace roots are not a hard filesystem boundary: pi can operate outside them. They are communicated to the model (workspace awareness), not enforced as a sandbox.
- Queue is implemented client-side and should work like pi's `one-at-a-time`
- ~~ACP clients don't yet suport session history, but ACP sessions from `pi-acp` can be `/resume`d in pi directly~~

## License

MIT (see [LICENSE](LICENSE)).
