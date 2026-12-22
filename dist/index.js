#!/usr/bin/env node

// src/index.ts
import { ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import { agentProtocolRouter } from "@agentclientprotocol/sdk/experimental/v2/unstable";

// src/acp/v1-app.ts
import { agent as createAgentApp } from "@agentclientprotocol/sdk/unstable";

// src/acp/agent.ts
import {
  RequestError as RequestError5
} from "@agentclientprotocol/sdk/unstable";

// src/acp/auth.ts
var PI_SETUP_METHOD_ID = "pi_terminal_login";
function getAuthMethods(opts) {
  const supportsTerminalAuthMeta = opts?.supportsTerminalAuthMeta ?? true;
  const clientSupportsTerminalAuth = opts?.clientSupportsTerminalAuth ?? false;
  const method = {
    id: PI_SETUP_METHOD_ID,
    name: "Launch pi in the terminal",
    description: "Start pi in an interactive terminal to configure API keys or login"
  };
  if (clientSupportsTerminalAuth) {
    method.type = "terminal";
    method.args = ["--terminal-login"];
    method.env = {};
  }
  if (supportsTerminalAuthMeta) {
    const launch = terminalAuthLaunchSpec();
    method._meta = {
      ...method._meta ?? {},
      "terminal-auth": {
        ...launch,
        label: "Launch pi"
      }
    };
  }
  return [method];
}
function terminalAuthLaunchSpec(argv = process.argv) {
  const argv0 = argv[0] || "node";
  const argv1 = argv[1];
  const script = argv1 && /\.(js|mjs|cjs)$/iu.test(argv1) ? argv1 : null;
  if (script) return { command: argv0, args: [script, "--terminal-login"] };
  return { command: process.execPath || argv0, args: ["--terminal-login"] };
}

// src/acp/prompt-error.ts
import { RequestError } from "@agentclientprotocol/sdk";
var FALLBACK = "The agent could not complete the request. No error details were provided.";
var AUTH_FAILURE_PATTERNS = [
  /\b401\b|\bunauthorized\b|\bauthentication(?:_error|\s+(?:failed|required))\b/i,
  /\b(?:invalid|incorrect|expired|missing|revoked)\s+(?:api[ _-]?key|(?:(?:authentication|access|refresh|auth)\s+)?token|credentials?)\b/i,
  /\b(?:api[ _-]?key|token|credentials?)\s+(?:(?:is|has|was)\s+)?(?:invalid|incorrect|expired|missing|revoked|required|not (?:valid|found|configured|set|provided))\b/i,
  /\bno\s+(?:api[ _-]?key|credentials?)\b/i
];
function messageOf(value) {
  if (typeof value === "string") return value.trim() || void 0;
  if (value && typeof value === "object" && "message" in value && typeof value.message === "string") {
    return value.message.trim() || void 0;
  }
  return void 0;
}
function toPromptError(error) {
  if (error instanceof RequestError) return error;
  let message = messageOf(error) ?? FALLBACK;
  const match = message.match(/^(?:(?<status>\d{3}):?\s+)?(?<body>\{[\s\S]*\})$/);
  if (match?.groups) {
    const { status, body } = match.groups;
    try {
      const parsed = JSON.parse(body);
      const nested = parsed && typeof parsed === "object" && "error" in parsed ? parsed.error : void 0;
      message = `${status ? `${status}: ` : ""}${messageOf(nested) ?? messageOf(parsed) ?? FALLBACK}`;
    } catch {
    }
  }
  const authRequired = AUTH_FAILURE_PATTERNS.some((pattern) => pattern.test(message));
  message = message.length > 4e3 ? `${message.slice(0, 4e3)}...` : message;
  if (authRequired) return RequestError.authRequired({ authMethods: getAuthMethods() }, message);
  return RequestError.internalError(void 0, message);
}

// src/acp/session.ts
import { RequestError as RequestError3 } from "@agentclientprotocol/sdk/unstable";
import { readFileSync as readFileSync4 } from "fs";
import { isAbsolute, resolve as resolvePath } from "path";

// src/pi-rpc/process.ts
import { spawn } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import * as readline from "readline";
import { StringDecoder } from "string_decoder";
import crossSpawn from "cross-spawn";

// src/pi-rpc/command.ts
import { platform } from "os";
function defaultPiCommand() {
  return platform() === "win32" ? "pi.cmd" : "pi";
}
function getPiCommand(override) {
  return override ?? defaultPiCommand();
}
function shouldUseShellForPiCommand(cmd) {
  if (platform() !== "win32") return false;
  const normalized = cmd.trim().toLowerCase();
  return normalized.endsWith(".cmd") || normalized.endsWith(".bat");
}

// src/pi-rpc/process.ts
var PiRpcSpawnError = class extends Error {
  /** Underlying spawn error code, e.g. ENOENT, EACCES */
  code;
  constructor(message, opts) {
    super(message);
    this.name = "PiRpcSpawnError";
    this.code = opts?.code;
    this.cause = opts?.cause;
  }
};
var ESC = String.fromCharCode(27);
var CSI = String.fromCharCode(155);
var ANSI_ESCAPE_REGEX = new RegExp(
  `[${ESC}${CSI}][[\\]()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]`,
  "g"
);
var STDERR_TAIL_LINES = 10;
var STDERR_DRAIN_TIMEOUT_MS = 250;
var delay = (ms) => new Promise((resolve5) => setTimeout(resolve5, ms));
var stderrErrorsIgnored = false;
function writeStderr(text) {
  if (!stderrErrorsIgnored) {
    process.stderr.on("error", () => {
    });
    stderrErrorsIgnored = true;
  }
  if (process.stderr.destroyed || !process.stderr.writable) return;
  try {
    process.stderr.write(text);
  } catch {
  }
}
function stripAnsi(s) {
  return s.replace(ANSI_ESCAPE_REGEX, "");
}
var SESSION_STATS_TIMEOUT_MS = 1e3;
function buildPiRpcArgs(params) {
  const args = ["--mode", "rpc", "--no-themes"];
  if (params.sessionPath) args.push("--session", params.sessionPath);
  for (const extensionPath of params.extensionPaths ?? []) args.push("--extension", extensionPath);
  return args;
}
function buildWorkspaceRootsPrompt(cwd, dirs) {
  return [
    "<workspace_roots>",
    `Primary working directory: ${cwd}`,
    "Additional workspace roots (also part of the user's workspace):",
    ...dirs.map((dir) => `- ${dir}`),
    "</workspace_roots>",
    "The user's workspace spans the primary working directory and the additional workspace roots listed above. Treat files under the additional roots as part of the workspace: read, search, and edit them using absolute paths. Relative paths still resolve against the primary working directory."
  ].join("\n");
}
var PiRpcProcess = class _PiRpcProcess {
  child;
  pending = /* @__PURE__ */ new Map();
  eventHandlers = [];
  // Events pi sends before anyone listens, e.g. extension messages from session_start during the
  // startup handshake. The first listener receives them, in order, before any later event.
  earlyEvents = [];
  preludeLines = [];
  stderrTail = [];
  terminalError = null;
  exitHandlers = [];
  constructor(child) {
    this.child = child;
    const stderrTag = `[pi ${child.pid ?? "?"}]`;
    const stderrLines = readline.createInterface({ input: child.stderr });
    stderrLines.on("line", (line) => {
      const cleaned = stripAnsi(line).trimEnd();
      if (!cleaned) return;
      writeStderr(`${stderrTag} ${cleaned}
`);
      this.stderrTail.push(cleaned);
      if (this.stderrTail.length > STDERR_TAIL_LINES) this.stderrTail.shift();
    });
    const stderrDrained = new Promise((resolve5) => stderrLines.once("close", resolve5));
    const decoder = new StringDecoder("utf8");
    let partial = [];
    const onLine = (line) => {
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (this.terminalError || !line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        const cleaned = stripAnsi(String(line)).trimEnd();
        if (cleaned) {
          this.preludeLines.push(cleaned);
          writeStderr(`${stderrTag} ${cleaned}
`);
        }
        return;
      }
      if (msg?.type === "response") {
        const id = typeof msg.id === "string" ? msg.id : void 0;
        if (id !== void 0) this.pending.get(id)?.resolve(msg);
        return;
      }
      if (this.earlyEvents) {
        this.earlyEvents.push(msg);
        return;
      }
      for (const h of this.eventHandlers) h(msg);
    };
    const takeLine = (tail) => {
      partial.push(tail);
      const line = partial.join("");
      partial = [];
      return line;
    };
    child.stdout.on("data", (chunk) => {
      const text = decoder.write(chunk);
      let start = 0;
      let nl;
      while ((nl = text.indexOf("\n", start)) !== -1) {
        onLine(takeLine(text.slice(start, nl)));
        start = nl + 1;
      }
      if (start < text.length) partial.push(text.slice(start));
    });
    child.stdout.on("end", () => {
      const line = takeLine(decoder.end());
      if (line) onLine(line);
    });
    let exitReason;
    let stdinError;
    let finishing = false;
    const finishWithStderrTail = () => {
      if (finishing) return;
      finishing = true;
      void Promise.race([stderrDrained, delay(STDERR_DRAIN_TIMEOUT_MS)]).then(() => {
        const reason = exitReason ?? stdinError?.message ?? "pi process exited";
        const tail = this.stderrTail.length ? `:
${this.stderrTail.join("\n")}` : "";
        this.finish(new Error(`${reason}${tail}`, { cause: stdinError }));
      });
    };
    child.on("exit", (code, signal) => {
      exitReason = `pi process exited (code=${code}, signal=${signal})`;
      finishWithStderrTail();
    });
    child.stdin.on("error", (err) => {
      stdinError = err;
      finishWithStderrTail();
    });
    child.on("error", (err) => this.finish(err));
  }
  static async spawn(params) {
    const cmd = getPiCommand(params.piCommand);
    const args = buildPiRpcArgs(params);
    let workspaceRootsDir = null;
    if (params.additionalDirectories && params.additionalDirectories.length > 0) {
      workspaceRootsDir = mkdtempSync(join(tmpdir(), "pi-acp-"));
      const promptFile = join(workspaceRootsDir, "workspace-roots.txt");
      writeFileSync(promptFile, buildWorkspaceRootsPrompt(params.cwd, params.additionalDirectories), "utf-8");
      args.push("--append-system-prompt", promptFile);
    }
    const tempDirs = [...params.cleanupDirs ?? []];
    if (workspaceRootsDir) tempDirs.push(workspaceRootsDir);
    const removeTempDirs = () => {
      for (const dir of tempDirs.splice(0)) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
        }
      }
    };
    const start = shouldUseShellForPiCommand(cmd) ? crossSpawn : spawn;
    const child = start(cmd, args, {
      cwd: params.cwd,
      stdio: "pipe",
      env: params.env ? { ...process.env, ...params.env } : process.env
    });
    child.on("exit", removeTempDirs);
    child.on("error", removeTempDirs);
    try {
      await new Promise((resolve5, reject) => {
        const onSpawn = () => {
          cleanup();
          resolve5();
        };
        const onError = (err) => {
          cleanup();
          reject(err);
        };
        const cleanup = () => {
          child.off("spawn", onSpawn);
          child.off("error", onError);
        };
        child.once("spawn", onSpawn);
        child.once("error", onError);
      });
    } catch (e) {
      removeTempDirs();
      const code = typeof e?.code === "string" ? e.code : void 0;
      if (code === "ENOENT") {
        throw new PiRpcSpawnError(
          `Could not start pi: executable not found (command: ${cmd}). Pi needs to be installed before it can run in ACP clients. Install it via \`npm install -g @earendil-works/pi-coding-agent\` or ensure \`pi\` is on your PATH. Then try again.`,
          { code, cause: e }
        );
      }
      if (code === "EACCES") {
        throw new PiRpcSpawnError(`Could not start pi: permission denied (command: ${cmd}).`, { code, cause: e });
      }
      throw new PiRpcSpawnError(`Could not start pi (command: ${cmd}).`, { code, cause: e });
    }
    const proc = new _PiRpcProcess(child);
    try {
      const state = await proc.getState();
      const sessionFile = typeof state?.sessionFile === "string" ? state.sessionFile : null;
      if (sessionFile) {
        const { mkdirSync: mkdirSync2 } = await import("fs");
        const { dirname: dirname3 } = await import("path");
        mkdirSync2(dirname3(sessionFile), { recursive: true });
      }
    } catch {
    }
    return proc;
  }
  onEvent(handler) {
    this.eventHandlers.push(handler);
    if (this.eventHandlers.length === 1 && this.earlyEvents) {
      queueMicrotask(() => {
        const early = this.earlyEvents ?? [];
        this.earlyEvents = null;
        for (const ev of early) for (const h of this.eventHandlers) h(ev);
      });
    }
    return () => {
      this.eventHandlers = this.eventHandlers.filter((h) => h !== handler);
    };
  }
  onExit(handler) {
    if (this.terminalError) handler(this.terminalError);
    else this.exitHandlers.push(handler);
    return () => {
      this.exitHandlers = this.exitHandlers.filter((h) => h !== handler);
    };
  }
  finish(error) {
    if (this.terminalError) return;
    this.terminalError = error;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    for (const handler of this.exitHandlers) handler(error);
    this.exitHandlers = [];
    this.eventHandlers = [];
  }
  dispose(signal = "SIGTERM") {
    this.finish(new Error("pi process disposed"));
    if (this.child.killed) return;
    try {
      this.child.kill(signal);
    } catch {
    }
  }
  /**
   * Human-readable stdout lines emitted before RPC NDJSON begins (e.g. Context/Skills/Extensions info).
   * Themes are typically noisy/less useful for ACP, so callers can filter as needed.
   */
  consumePreludeLines() {
    const lines = this.preludeLines.splice(0, this.preludeLines.length);
    return lines;
  }
  async prompt(message, images = []) {
    const res = await this.request({ type: "prompt", message, images });
    if (!res.success) throw new Error(`pi prompt failed: ${res.error ?? JSON.stringify(res.data)}`);
    const disposition = res.data && typeof res.data === "object" && "disposition" in res.data ? res.data.disposition : void 0;
    return disposition === "started" || disposition === "queued" || disposition === "handled" ? disposition : void 0;
  }
  async steer(message, images = []) {
    const res = await this.request({ type: "steer", message, images });
    if (!res.success) throw new Error(`pi steer failed: ${res.error ?? JSON.stringify(res.data)}`);
  }
  /** Remove queued steering and follow-up messages that pi has not delivered yet. */
  async clearQueue() {
    const res = await this.request({ type: "clear_queue" });
    if (!res.success) throw new Error(`pi clear_queue failed: ${res.error ?? JSON.stringify(res.data)}`);
  }
  async abort() {
    const res = await this.request({ type: "abort" });
    if (!res.success) throw new Error(`pi abort failed: ${res.error ?? JSON.stringify(res.data)}`);
  }
  async getState() {
    const res = await this.request({ type: "get_state" });
    if (!res.success) throw new Error(`pi get_state failed: ${res.error ?? JSON.stringify(res.data)}`);
    return res.data;
  }
  async getAvailableModels() {
    const res = await this.request({ type: "get_available_models" });
    if (!res.success) throw new Error(`pi get_available_models failed: ${res.error ?? JSON.stringify(res.data)}`);
    return res.data;
  }
  async setModel(provider, modelId) {
    const res = await this.request({ type: "set_model", provider, modelId });
    if (!res.success) throw new Error(`pi set_model failed: ${res.error ?? JSON.stringify(res.data)}`);
    return res.data;
  }
  async getAvailableThinkingLevels() {
    const res = await this.request({ type: "get_available_thinking_levels" });
    if (!res.success)
      throw new Error(`pi get_available_thinking_levels failed: ${res.error ?? JSON.stringify(res.data)}`);
    const data = res.data;
    const levels = data && typeof data === "object" && "levels" in data ? data.levels : void 0;
    if (!Array.isArray(levels) || levels.length === 0 || !levels.every((level) => typeof level === "string" && level.length > 0)) {
      throw new Error("pi get_available_thinking_levels returned invalid levels");
    }
    return levels;
  }
  async setThinkingLevel(level) {
    const res = await this.request({ type: "set_thinking_level", level });
    if (!res.success) throw new Error(`pi set_thinking_level failed: ${res.error ?? JSON.stringify(res.data)}`);
  }
  async setFollowUpMode(mode) {
    const res = await this.request({ type: "set_follow_up_mode", mode });
    if (!res.success) throw new Error(`pi set_follow_up_mode failed: ${res.error ?? JSON.stringify(res.data)}`);
  }
  async setSteeringMode(mode) {
    const res = await this.request({ type: "set_steering_mode", mode });
    if (!res.success) throw new Error(`pi set_steering_mode failed: ${res.error ?? JSON.stringify(res.data)}`);
  }
  async compact(customInstructions) {
    const res = await this.request({ type: "compact", customInstructions });
    if (!res.success) throw new Error(`pi compact failed: ${res.error ?? JSON.stringify(res.data)}`);
    return res.data;
  }
  async setAutoCompaction(enabled) {
    const res = await this.request({ type: "set_auto_compaction", enabled });
    if (!res.success) throw new Error(`pi set_auto_compaction failed: ${res.error ?? JSON.stringify(res.data)}`);
  }
  async getSessionStats(timeoutMs) {
    const res = await this.request({ type: "get_session_stats" }, { timeoutMs });
    if (!res.success) throw new Error(`pi get_session_stats failed: ${res.error ?? JSON.stringify(res.data)}`);
    return res.data ?? {};
  }
  async setSessionName(name) {
    const res = await this.request({ type: "set_session_name", name });
    if (!res.success) throw new Error(`pi set_session_name failed: ${res.error ?? JSON.stringify(res.data)}`);
  }
  async exportHtml(outputPath) {
    const res = await this.request({ type: "export_html", outputPath });
    if (!res.success) throw new Error(`pi export_html failed: ${res.error ?? JSON.stringify(res.data)}`);
    const data = res.data;
    return { path: String(data?.path ?? "") };
  }
  async switchSession(sessionPath) {
    const res = await this.request({ type: "switch_session", sessionPath });
    if (!res.success) throw new Error(`pi switch_session failed: ${res.error ?? JSON.stringify(res.data)}`);
  }
  /** Duplicate the active branch into a new session (pi `clone`). */
  async clone() {
    const res = await this.request({ type: "clone" });
    if (!res.success) throw new Error(`pi clone failed: ${res.error ?? JSON.stringify(res.data)}`);
    return res.data;
  }
  async getMessages() {
    const res = await this.request({ type: "get_messages" });
    if (!res.success) throw new Error(`pi get_messages failed: ${res.error ?? JSON.stringify(res.data)}`);
    return res.data;
  }
  async getCommands(timeoutMs) {
    const res = await this.request({ type: "get_commands" }, { timeoutMs });
    if (!res.success) throw new Error(`pi get_commands failed: ${res.error ?? JSON.stringify(res.data)}`);
    return res.data;
  }
  async sendExtensionUiResponse(response) {
    await this.writeLine(`${JSON.stringify({ type: "extension_ui_response", ...response })}
`);
  }
  request(cmd, opts) {
    const id = crypto.randomUUID();
    const withId = { ...cmd, id };
    const timeoutMs = opts?.timeoutMs;
    const line = `${JSON.stringify(withId)}
`;
    return new Promise((resolve5, reject) => {
      let timer;
      const drop = () => {
        if (timer !== void 0) {
          clearTimeout(timer);
          timer = void 0;
        }
        return this.pending.delete(id);
      };
      this.pending.set(id, {
        resolve: (res) => {
          drop();
          resolve5(res);
        },
        reject: (error) => {
          drop();
          reject(error);
        }
      });
      if (timeoutMs !== void 0) {
        timer = setTimeout(() => {
          timer = void 0;
          if (!this.pending.delete(id)) return;
          reject(new Error(`pi ${cmd.type} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }
      void this.writeLine(line).catch((error) => {
        if (!drop()) return;
        reject(error);
      });
    });
  }
  writeLine(line) {
    if (this.terminalError) return Promise.reject(this.terminalError);
    return new Promise((resolve5, reject) => {
      try {
        this.child.stdin.write(line, (error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve5();
        });
      } catch (error) {
        reject(error);
      }
    });
  }
};

// src/acp/mcp-bridge.ts
import { mkdtempSync as mkdtempSync2, rmSync as rmSync2, writeFileSync as writeFileSync2 } from "fs";
import { tmpdir as tmpdir2 } from "os";
import { join as join2 } from "path";
var MCP_CONFIG_ENV = "PI_ACP_MCP_CONFIG";
function createMcpBridge(servers) {
  if (servers.length === 0) return null;
  const dir = mkdtempSync2(join2(tmpdir2(), "pi-acp-mcp-"));
  const configFile = join2(dir, "servers.json");
  writeFileSync2(configFile, JSON.stringify(servers, null, 2), "utf-8");
  const extensionPath = join2(dir, "mcp-bridge.js");
  writeFileSync2(extensionPath, MCP_BRIDGE_SOURCE, "utf-8");
  return { dir, extensionPath, configFile };
}
function disposeMcpBridge(bridge) {
  if (!bridge) return;
  try {
    rmSync2(bridge.dir, { recursive: true, force: true });
  } catch {
  }
}
var MCP_BRIDGE_SOURCE = `import { readFileSync } from "node:fs"

export default function registerAcpMcpServers(pi) {
  const configPath = process.env.${MCP_CONFIG_ENV}
  if (!configPath) return

  if (typeof pi.registerMcpServer !== "function") {
    console.error("pi-acp: this pi version cannot register MCP servers; ACP mcpServers were ignored")
    return
  }

  let entries
  try {
    entries = JSON.parse(readFileSync(configPath, "utf8"))
  } catch (error) {
    console.error("pi-acp: could not read MCP bridge config: " + (error?.message ?? error))
    return
  }

  if (!Array.isArray(entries)) return

  for (const entry of entries) {
    try {
      pi.registerMcpServer(entry.name, entry.config)
    } catch (error) {
      console.error('pi-acp: failed to register MCP server "' + entry.name + '": ' + (error?.message ?? error))
    }
  }
}
`;

// src/acp/extension-spawn.ts
function buildExtensionSpawnParams(mcpBridge, planBridge) {
  const extensionPaths = [];
  const cleanupDirs = [];
  if (mcpBridge) {
    extensionPaths.push(mcpBridge.extensionPath);
    cleanupDirs.push(mcpBridge.dir);
  }
  if (planBridge) {
    extensionPaths.push(planBridge.extensionPath);
    cleanupDirs.push(planBridge.dir);
  }
  if (extensionPaths.length === 0) return {};
  return {
    extensionPaths,
    cleanupDirs,
    ...mcpBridge ? { env: { [MCP_CONFIG_ENV]: mcpBridge.configFile } } : {}
  };
}

// src/acp/translate/plan.ts
function planFromTodoArgs(args) {
  const todos = args?.todos;
  if (!Array.isArray(todos)) return null;
  const entries = [];
  for (const todo of todos) {
    if (!todo || typeof todo !== "object") continue;
    const record = todo;
    const content = typeof record.content === "string" ? record.content.trim() : "";
    if (!content) continue;
    entries.push({
      content,
      status: toStatus(record.status),
      priority: toPriority(record.priority)
    });
  }
  if (entries.length === 0) return null;
  return { sessionUpdate: "plan", entries };
}
function toStatus(value) {
  return value === "in_progress" || value === "completed" ? value : "pending";
}
function toPriority(value) {
  return value === "high" || value === "low" ? value : "medium";
}

// src/acp/auth-required.ts
import { RequestError as RequestError2 } from "@agentclientprotocol/sdk/unstable";
function maybeAuthRequiredError(err) {
  const msg = String(err?.message ?? err ?? "");
  const s = msg.toLowerCase();
  const patterns = [
    "api key",
    "apikey",
    "missing key",
    "no key",
    "not configured",
    "unauthorized",
    "authentication",
    "permission denied",
    "forbidden",
    "401",
    "403"
  ];
  const hit = patterns.some((p) => s.includes(p));
  if (!hit) return null;
  return RequestError2.authRequired(
    {
      authMethods: getAuthMethods()
    },
    "Configure an API key or log in with an OAuth provider."
  );
}

// src/acp/session-store.ts
import { mkdirSync, readFileSync, writeFileSync as writeFileSync3 } from "fs";
import { dirname } from "path";

// src/acp/paths.ts
import { homedir } from "os";
import { join as join3 } from "path";
function getPiAcpDir() {
  return join3(homedir(), ".pi", "pi-acp");
}
function getPiAcpSessionMapPath() {
  return join3(getPiAcpDir(), "session-map.json");
}

// src/acp/session-store.ts
function ensureParentDir(path) {
  mkdirSync(dirname(path), { recursive: true });
}
function loadFile(path) {
  try {
    const raw = readFileSync(path, "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed?.version !== 1 || typeof parsed.sessions !== "object" || !parsed.sessions) {
      return { version: 1, sessions: {} };
    }
    return parsed;
  } catch {
    return { version: 1, sessions: {} };
  }
}
function saveFile(path, data) {
  ensureParentDir(path);
  writeFileSync3(path, JSON.stringify(data, null, 2) + "\n", "utf-8");
}
var SessionStore = class {
  path;
  constructor(path = getPiAcpSessionMapPath()) {
    this.path = path;
  }
  get(sessionId) {
    const db = loadFile(this.path);
    return db.sessions[sessionId] ?? null;
  }
  upsert(entry) {
    const db = loadFile(this.path);
    db.sessions[entry.sessionId] = {
      sessionId: entry.sessionId,
      cwd: entry.cwd,
      sessionFile: entry.sessionFile,
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    saveFile(this.path, db);
  }
  delete(sessionId) {
    const db = loadFile(this.path);
    if (!db.sessions[sessionId]) return;
    delete db.sessions[sessionId];
    saveFile(this.path, db);
  }
};

// src/acp/slash-commands.ts
import { existsSync as existsSync2, readdirSync, readFileSync as readFileSync3 } from "fs";
import { join as join5, resolve as resolve2 } from "path";

// src/acp/pi-settings.ts
import { existsSync, readFileSync as readFileSync2 } from "fs";
import { homedir as homedir2 } from "os";
import { join as join4, resolve } from "path";
function isObject(x) {
  return Boolean(x) && typeof x === "object" && !Array.isArray(x);
}
function deepMerge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) {
    const av = out[k];
    if (isObject(av) && isObject(v)) out[k] = deepMerge(av, v);
    else out[k] = v;
  }
  return out;
}
function readJsonFile(path) {
  try {
    if (!existsSync(path)) return {};
    const raw = readFileSync2(path, "utf-8");
    const data = JSON.parse(raw);
    return isObject(data) ? data : {};
  } catch {
    return {};
  }
}
function getMergedSettings(cwd) {
  const globalSettingsPath = join4(getAgentDir(), "settings.json");
  const projectSettingsPath = resolve(cwd, ".pi", "settings.json");
  const global = readJsonFile(globalSettingsPath);
  const project = readJsonFile(projectSettingsPath);
  return deepMerge(global, project);
}
function expandHome(path) {
  if (path === "~") return homedir2();
  if (path.startsWith("~/") || process.platform === "win32" && path.startsWith("~\\")) {
    return join4(homedir2(), path.slice(2));
  }
  return path;
}
function getAgentDir() {
  const dir = process.env.PI_CODING_AGENT_DIR;
  return dir ? resolve(expandHome(dir)) : join4(homedir2(), ".pi", "agent");
}
function getEnableSkillCommands(cwd) {
  const merged = getMergedSettings(cwd);
  const direct = merged.enableSkillCommands;
  if (typeof direct === "boolean") return direct;
  const nested = isObject(merged.skills) ? merged.skills.enableSkillCommands : void 0;
  if (typeof nested === "boolean") return nested;
  return true;
}
function getQuietStartup(cwd) {
  const merged = getMergedSettings(cwd);
  const direct = merged.quietStartup;
  if (typeof direct === "boolean") return direct;
  const legacy = merged.quietStart;
  if (typeof legacy === "boolean") return legacy;
  return false;
}
function getStartupInfoMode(cwd) {
  if (getQuietStartup(cwd)) return "off";
  const raw = (process.env.PI_ACP_STARTUP_INFO ?? "").trim().toLowerCase();
  if (raw === "notice") return "notice";
  if (raw === "1" || raw === "true" || raw === "on" || raw === "yes" || raw === "full") return "full";
  return "off";
}

// src/acp/slash-commands.ts
function parseFrontmatter(content) {
  const frontmatter = {};
  if (!content.startsWith("---")) return { frontmatter, content };
  const endIndex = content.indexOf("\n---", 3);
  if (endIndex === -1) return { frontmatter, content };
  const frontmatterBlock = content.slice(4, endIndex);
  const remaining = content.slice(endIndex + 4).trim();
  for (const line of frontmatterBlock.split("\n")) {
    const match = line.match(/^(\w+):\s*(.*)$/);
    if (match) frontmatter[match[1]] = match[2].trim();
  }
  return { frontmatter, content: remaining };
}
function loadCommandsFromDir(dir, source, subdir = "") {
  const commands = [];
  if (!existsSync2(dir)) return commands;
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join5(dir, entry.name);
      if (entry.isDirectory()) {
        const newSubdir = subdir ? `${subdir}:${entry.name}` : entry.name;
        commands.push(...loadCommandsFromDir(fullPath, source, newSubdir));
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      try {
        const rawContent = readFileSync3(fullPath, "utf-8");
        const { frontmatter, content } = parseFrontmatter(rawContent);
        const name = entry.name.slice(0, -3);
        const sourceStr = source === "user" ? subdir ? `(user:${subdir})` : "(user)" : subdir ? `(project:${subdir})` : "(project)";
        let description = frontmatter.description || "";
        if (!description) {
          const firstLine = content.split("\n").find((l) => l.trim());
          if (firstLine) {
            description = firstLine.slice(0, 60);
            if (firstLine.length > 60) description += "...";
          }
        }
        description = description ? `${description} ${sourceStr}` : sourceStr;
        commands.push({
          name,
          description,
          content,
          source: sourceStr
        });
      } catch {
      }
    }
  } catch {
  }
  return commands;
}
function loadSlashCommands(cwd) {
  const commands = [];
  const userDir = join5(getAgentDir(), "prompts");
  const projectDir = resolve2(cwd, ".pi", "prompts");
  commands.push(...loadCommandsFromDir(userDir, "user"));
  commands.push(...loadCommandsFromDir(projectDir, "project"));
  return commands;
}
function toAvailableCommands(fileCommands) {
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const c of fileCommands) {
    if (seen.has(c.name)) continue;
    seen.add(c.name);
    out.push({
      name: c.name,
      description: c.description
      // input: omitted for now (pi commands don't specify this)
    });
  }
  return out;
}
function parseCommandArgs(argsString) {
  const args = [];
  let current = "";
  let inQuote = null;
  for (let i = 0; i < argsString.length; i++) {
    const ch = argsString[i];
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === " " || ch === "	") {
      if (current) {
        args.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) args.push(current);
  return args;
}
function substituteArgs(content, args) {
  let result = content;
  result = result.replace(/\$@/g, args.join(" "));
  result = result.replace(/\$(\d+)/g, (_m, num) => {
    const idx = Number.parseInt(String(num), 10) - 1;
    return args[idx] ?? "";
  });
  return result;
}
function expandSlashCommand(text, fileCommands) {
  if (!text.startsWith("/")) return text;
  const spaceIndex = text.indexOf(" ");
  const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
  const argsString = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);
  const cmd = fileCommands.find((c) => c.name === commandName);
  if (!cmd) return text;
  const args = parseCommandArgs(argsString);
  return substituteArgs(cmd.content, args);
}

// src/acp/title.ts
import { spawn as spawn2 } from "child_process";
import crossSpawn2 from "cross-spawn";
var TITLE_TIMEOUT_MS = 2e4;
var TITLE_MAX_CHARS = 36;
var PREFERRED_TITLE_CHARS = 28;
var TITLE_USER_PROMPT_MAX_BYTES = 800;
var TITLE_ASSISTANT_MAX_CHARS = 300;
var TITLE_SYSTEM_PROMPT = "You name coding sessions. Reply with the title only.";
var TITLE_INSTRUCTIONS = `Generate a short, complete title for this coding session.

Rules:
- Same language as the user.
- Write a title, not a sentence: state the task as an action and its object.
- Drop background, conditions and consequences ("when...", "because...", "so that...").
- Be concise, but keep every word the meaning needs.
- Prefer 2-6 words (or the equivalent in your language).
- Aim for ${String(PREFERRED_TITLE_CHARS)} characters or fewer; never exceed ${String(TITLE_MAX_CHARS)}.
- Preserve important technical names.
- Never end mid-word or on a dangling connector.
- Use the assistant reply only to disambiguate the task; the user's message is the subject.
- No "Title:" prefix, no quotes, no markdown, no trailing punctuation.

Examples:
- "fix the flaky retry test in the auth suite" \u2192 "Fix flaky retry test"
- "Help me fix the JWT parser crash when the token has two dots" \u2192 "Fix JWT parser crash"
- "Please investigate why the build script is so slow in this repository" \u2192 "Investigate slow build"
- "Add Redis-backed distributed lock with automatic renewal and timeout release" \u2192 "Add Redis distributed lock"
- "\u5E2E\u6211\u4FEE\u590D\u5F53\u4EE4\u724C\u5305\u542B\u4E24\u4E2A\u70B9\u7684\u65F6\u5019 JWT \u89E3\u6790\u5668\u5D29\u6E83\u7684\u95EE\u9898" \u2192 "\u4FEE\u590D JWT \u89E3\u6790\u5D29\u6E83"
- "\u6392\u67E5\u4E00\u4E0B\u8FD9\u4E2A\u4ED3\u5E93\u7684\u6784\u5EFA\u811A\u672C\u4E3A\u4EC0\u4E48\u8FD9\u4E48\u6162" \u2192 "\u6392\u67E5\u6784\u5EFA\u811A\u672C\u6162\u7684\u539F\u56E0"`;
function isTitleGenerationEnabled() {
  const raw = process.env.PI_ACP_AUTO_TITLE?.trim().toLowerCase();
  if (!raw) return true;
  return !(raw === "0" || raw === "false" || raw === "off" || raw === "no");
}
function normalizeText(text) {
  return text.replace(/\r\n?/gu, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "").replace(/\s+/gu, " ").trim();
}
function truncateUtf8(text, maxBytes) {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 192) === 128) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}
function clipChars(text, maxChars) {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  const budget = Math.max(1, maxChars - 1);
  const head = Math.ceil(budget / 2);
  const tail = budget - head;
  return chars.slice(0, head).join("") + "\u2026" + (tail > 0 ? chars.slice(-tail).join("") : "");
}
function buildTitlePrompt(request) {
  const parts = [
    TITLE_INSTRUCTIONS,
    "",
    "<first_user_message>",
    truncateUtf8(normalizeText(request.userPrompt), TITLE_USER_PROMPT_MAX_BYTES),
    "</first_user_message>"
  ];
  const assistant = clipChars(normalizeText(request.assistantText), TITLE_ASSISTANT_MAX_CHARS);
  if (assistant) parts.push("", "<assistant_reply>", assistant, "</assistant_reply>");
  parts.push("", "Title:");
  return parts.join("\n");
}
var FILLER_PREFIX = /^(?:please\b|pls\b|kindly\b|help\s+me\b|help\s+to\b|can\s+you\b|could\s+you\b|would\s+you\b|请问|请(?!求)|帮我|帮忙|麻烦(?!的))[,，!！\s]*/iu;
var DANGLING_ENDINGS = /* @__PURE__ */ new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "for",
  "with",
  "without",
  "of",
  "to",
  "from",
  "at",
  "by",
  "as",
  "via",
  "using",
  "than",
  "because",
  "about",
  "after",
  "before",
  "between",
  "through",
  "during",
  "against",
  "per",
  "when",
  "while",
  "if",
  "unless",
  "until",
  "where",
  "which",
  "that",
  "who",
  "whom",
  "whose",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "am",
  "has",
  "have",
  "had",
  "do",
  "does",
  "did",
  "can",
  "could",
  "will",
  "would",
  "shall",
  "should",
  "may",
  "might",
  "must"
]);
function trimDangling(title) {
  const words = title.split(/\s+/);
  while (words.length > 1) {
    const last = words[words.length - 1]?.toLowerCase().replace(/[.,;:!?]+$/u, "");
    if (last === void 0 || !DANGLING_ENDINGS.has(last)) break;
    words.pop();
  }
  return words.join(" ").trim();
}
var CLAUSE_SEPARATORS = /* @__PURE__ */ new Set([
  "\uFF0C",
  ",",
  "\uFF1B",
  ";",
  "\u3002",
  "\uFF01",
  "\uFF1F",
  "!",
  "?",
  "\uFF1A",
  ":",
  "\u2014",
  "\u2013"
]);
var CJK_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
function fitTitle(title, maxChars) {
  const chars = [...title];
  if (chars.length <= maxChars) return title;
  const head = chars.slice(0, maxChars).join("");
  for (let index = 1; index < head.length; index += 1) {
    if (!CLAUSE_SEPARATORS.has(head[index])) continue;
    const candidate = trimDangling(head.slice(0, index).trim());
    if ([...candidate].length >= 3) return candidate;
  }
  if (CJK_SCRIPT.test(title)) return void 0;
  const space = head.lastIndexOf(" ");
  if (space >= 7) {
    const candidate = trimDangling(head.slice(0, space).trim());
    if ([...candidate].length >= 8) return candidate;
  }
  return void 0;
}
function sanitizeGeneratedTitle(raw) {
  const line = raw.split(/\r?\n/u).map((part) => part.trim()).find((part) => part.length > 0 && !/^(?:```|~~~)/u.test(part));
  if (!line) return null;
  let title = line.replace(/^(?:session\s+)?(?:title|标题|主题)\s*(?:[:：]|\s-\s)\s*/iu, "").replace(/^[#>*\s]+/u, "").replace(/\*\*|__/gu, "").replace(/`/gu, "").replace(/^["'“”‘’「」《》]+|["'“”‘’「」《》]+$/gu, "").replace(/\s+/gu, " ");
  let stripped = false;
  for (let next = title.replace(FILLER_PREFIX, ""); next !== title; next = title.replace(FILLER_PREFIX, "")) {
    title = next;
    stripped = true;
  }
  if (stripped && /^[a-z]/u.test(title)) title = title.charAt(0).toUpperCase() + title.slice(1);
  title = trimDangling(title.replace(/[\s.,;:!?、，。；：！？…-]+$/gu, "").trim());
  if (title.length === 0) return null;
  if (/^(?:untitled|new session|session|title|session title|no title)$/i.test(title)) return null;
  return fitTitle(title, TITLE_MAX_CHARS) ?? null;
}
function titleRequestArgs(request) {
  const args = [
    "--print",
    "--mode",
    "json",
    "--no-session",
    "--no-tools",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    "--no-mcp",
    "--no-themes",
    "--no-approve",
    "--system-prompt",
    TITLE_SYSTEM_PROMPT
  ];
  if (request.provider && request.modelId) {
    args.push("--provider", request.provider, "--model", request.modelId);
  }
  return args;
}
function assistantTextFromRecord(record) {
  if (!record || typeof record !== "object") return null;
  const entry = record;
  if (entry.type !== "message_end" && entry.type !== "turn_end") return null;
  const message = entry.message;
  if (message?.role !== "assistant") return null;
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const text = content.map((block) => {
    const item = block;
    return item?.type === "text" && typeof item.text === "string" ? item.text : "";
  }).join("");
  return text || null;
}
function assistantTextFromJsonStream(stream2) {
  let text = "";
  for (const line of stream2.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let record;
    try {
      record = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const chunk = assistantTextFromRecord(record);
    if (chunk) text = chunk;
  }
  return text;
}
async function generateSessionTitle(request) {
  if (request.signal?.aborted) return null;
  const command = getPiCommand(request.piCommand);
  const start = shouldUseShellForPiCommand(command) ? crossSpawn2 : spawn2;
  let child;
  try {
    child = start(command, titleRequestArgs(request), {
      cwd: request.cwd,
      stdio: "pipe",
      env: process.env
    });
  } catch {
    return null;
  }
  return await new Promise((resolve5) => {
    let settled = false;
    let stdout = "";
    const onAbort = () => finish(null);
    const finish = (title) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
      if (!child.killed) child.kill();
      resolve5(title);
    };
    const timer = setTimeout(() => finish(null), TITLE_TIMEOUT_MS);
    timer.unref?.();
    request.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.length > 512 * 1024) stdout = stdout.slice(-64 * 1024);
    });
    child.stderr?.resume();
    child.on("error", () => finish(null));
    child.on("close", () => finish(sanitizeGeneratedTitle(assistantTextFromJsonStream(stdout))));
    child.stdin?.on("error", () => {
    });
    child.stdin?.end(buildTitlePrompt(request));
  });
}

// src/acp/translate/bash.ts
function isBashTool(toolName) {
  return toolName.toLowerCase() === "bash";
}
function bashCommand(value) {
  const record = value;
  const command = record?.command ?? record?.cmd ?? record?.args?.command ?? record?.args?.cmd ?? record?.input?.command ?? record?.input?.cmd ?? record?.rawInput?.command ?? record?.rawInput?.cmd ?? record?.toolInput?.command ?? record?.toolInput?.cmd ?? record?.details?.command ?? record?.details?.cmd;
  return typeof command === "string" && command.trim() ? command : void 0;
}
function bashResultText(result) {
  const record = result;
  const content = record?.content;
  if (Array.isArray(content)) {
    const texts = content.map((c) => {
      const block = c;
      return block.type === "text" && typeof block.text === "string" ? block.text : "";
    }).filter(Boolean);
    if (texts.length) return texts.join("");
  }
  const details = record?.details;
  const stdout = (typeof details?.stdout === "string" ? details.stdout : void 0) ?? (typeof record?.stdout === "string" ? record.stdout : void 0) ?? (typeof details?.output === "string" ? details.output : void 0) ?? (typeof record?.output === "string" ? record.output : void 0);
  const stderr = (typeof details?.stderr === "string" ? details.stderr : void 0) ?? (typeof record?.stderr === "string" ? record.stderr : void 0);
  return [stdout, stderr].filter((part) => typeof part === "string" && part.length > 0).join("\n");
}
function bashExitCode(result, isError) {
  const record = result;
  const details = record?.details;
  const exitCode = details?.exitCode ?? record?.exitCode ?? details?.code ?? record?.code;
  return typeof exitCode === "number" ? exitCode : isError ? 1 : 0;
}
function bashOutputDelta(previous, next) {
  return next.startsWith(previous) ? next.slice(previous.length) : next;
}
function bashTerminalContent(toolCallId) {
  return [{ type: "terminal", terminalId: toolCallId }];
}
function bashTerminalInfoMeta(toolCallId, cwd) {
  return { terminal_info: { terminal_id: toolCallId, cwd } };
}
function bashTerminalOutputMeta(toolCallId, data) {
  return { terminal_output: { terminal_id: toolCallId, data } };
}
function bashTerminalExitMeta(toolCallId, exitCode) {
  return { terminal_exit: { terminal_id: toolCallId, exit_code: exitCode, signal: null } };
}

// src/acp/translate/pi-tools.ts
function toolResultToText(result) {
  if (!result) return "";
  const details = result?.details;
  const diff = details?.diff;
  if (typeof diff === "string" && diff.trim()) {
    return diff;
  }
  const content = result.content;
  if (Array.isArray(content)) {
    const texts = content.map((c) => c?.type === "text" && typeof c.text === "string" ? c.text : "").filter(Boolean);
    if (texts.length) return texts.join("");
  }
  const stdout = (typeof details?.stdout === "string" ? details.stdout : void 0) ?? (typeof result?.stdout === "string" ? result.stdout : void 0) ?? (typeof details?.output === "string" ? details.output : void 0) ?? (typeof result?.output === "string" ? result.output : void 0);
  const stderr = (typeof details?.stderr === "string" ? details.stderr : void 0) ?? (typeof result?.stderr === "string" ? result.stderr : void 0);
  const exitCode = (typeof details?.exitCode === "number" ? details.exitCode : void 0) ?? (typeof result?.exitCode === "number" ? result.exitCode : void 0) ?? (typeof details?.code === "number" ? details.code : void 0) ?? (typeof result?.code === "number" ? result.code : void 0);
  if (typeof stdout === "string" && stdout.trim() || typeof stderr === "string" && stderr.trim()) {
    const parts = [];
    if (typeof stdout === "string" && stdout.trim()) parts.push(stdout);
    if (typeof stderr === "string" && stderr.trim()) parts.push(`stderr:
${stderr}`);
    if (typeof exitCode === "number") parts.push(`exit code: ${exitCode}`);
    return parts.join("\n\n").trimEnd();
  }
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

// src/acp/session.ts
var CONFIRM_PERMISSION_OPTIONS = [
  { optionId: "yes", name: "Yes", kind: "allow_once" },
  { optionId: "no", name: "No", kind: "reject_once" }
];
var DECLINE_OPTION_NAME = /^\s*(?:no|deny|denied|reject|decline|cancel|abort|refuse|disallow|block|not now)\b/i;
var NEGATED_APPROVAL_OPTION_NAME = /^\s*(?:do not|don['\u2019]?t|never)\s+(?:allow|approve|accept|run|proceed|continue)\b/i;
function toPermissionOptionKind(name) {
  return DECLINE_OPTION_NAME.test(name) || NEGATED_APPROVAL_OPTION_NAME.test(name) ? "reject_once" : "allow_once";
}
var EXTENSION_UI_RAW_INPUT_KEYS = ["title", "message", "options", "placeholder", "prefill"];
var CHOICE_OPTION_PREFIX = "choice-";
var TITLE_SOURCE_MAX_CHARS = 4e3;
function toUsageUpdate(stats) {
  const used = stats?.contextUsage?.tokens;
  const size = stats?.contextUsage?.contextWindow;
  if (typeof used !== "number" || !Number.isSafeInteger(used) || used < 0) return null;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return null;
  const cost = stats?.cost;
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost <= 0) {
    return { sessionUpdate: "usage_update", used, size };
  }
  return { sessionUpdate: "usage_update", used, size, cost: { amount: cost, currency: "USD" } };
}
function answerHoldMsFromEnv() {
  const raw = process.env.PI_ACP_THINK_HOLD_MS?.trim();
  const ms = raw ? Number(raw) : NaN;
  return Number.isFinite(ms) && ms >= 0 ? Math.min(ms, 2 ** 31 - 1) : 200;
}
function findUniqueLineNumber(text, needle) {
  if (!needle) return void 0;
  const first = text.indexOf(needle);
  if (first < 0) return void 0;
  const second = text.indexOf(needle, first + needle.length);
  if (second >= 0) return void 0;
  let line = 1;
  for (let i = 0; i < first; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}
function getToolPath(args) {
  const record = args;
  if (typeof record?.path === "string") return record.path;
  if (typeof record?.file_path === "string") return record.file_path;
  return void 0;
}
function getParsedEdits(args) {
  const record = args;
  const parsed = [];
  if (typeof record?.oldText === "string" && typeof record?.newText === "string") {
    parsed.push({ oldText: record.oldText, newText: record.newText });
  }
  let edits = record?.edits;
  if (typeof edits === "string") {
    try {
      edits = JSON.parse(edits);
    } catch {
      edits = void 0;
    }
  }
  if (Array.isArray(edits)) {
    for (const edit of edits) {
      const item = edit;
      if (typeof item?.oldText === "string" && typeof item?.newText === "string") {
        parsed.push({ oldText: item.oldText, newText: item.newText });
      }
    }
  }
  return parsed;
}
function getEditOldTexts(args) {
  const record = args;
  const oldTexts = getParsedEdits(args).map((edit) => edit.oldText);
  if (typeof record?.oldText === "string" && !oldTexts.includes(record.oldText)) oldTexts.push(record.oldText);
  let edits = record?.edits;
  if (typeof edits === "string") {
    try {
      edits = JSON.parse(edits);
    } catch {
      edits = void 0;
    }
  }
  if (Array.isArray(edits)) {
    for (const edit of edits) {
      const oldText = edit?.oldText;
      if (typeof oldText === "string" && !oldTexts.includes(oldText)) oldTexts.push(oldText);
    }
  }
  return oldTexts;
}
function toToolCallLocations(toolName, args, cwd, line) {
  const path = getToolPath(args);
  if (!path) return void 0;
  if (toolName === "read") {
    const offset = args.offset;
    line = typeof offset === "number" && Number.isSafeInteger(offset) && offset > 0 ? offset : void 0;
  }
  const resolvedPath = isAbsolute(path) ? path : resolvePath(cwd, path);
  return [{ path: resolvedPath, ...typeof line === "number" ? { line } : {} }];
}
var SessionManager = class {
  sessions = /* @__PURE__ */ new Map();
  store = new SessionStore();
  /** Dispose all sessions and their underlying pi subprocesses. */
  disposeAll() {
    for (const [id] of this.sessions) this.close(id);
  }
  /** Get a registered session if it exists (no throw). */
  maybeGet(sessionId) {
    return this.sessions.get(sessionId);
  }
  /**
   * Dispose a session's underlying pi process and remove it from the manager.
   * Used when clients explicitly reload a session and we want a fresh pi subprocess.
   */
  close(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    try {
      s.dispose();
      s.proc.dispose?.();
    } catch {
    }
    this.sessions.delete(sessionId);
  }
  /** Close all sessions except the one with `keepSessionId`. */
  closeAllExcept(keepSessionId) {
    for (const [id] of this.sessions) {
      if (id === keepSessionId) continue;
      this.close(id);
    }
  }
  async create(params) {
    let proc;
    try {
      proc = await PiRpcProcess.spawn({
        cwd: params.cwd,
        piCommand: params.piCommand,
        additionalDirectories: params.additionalDirectories,
        ...buildExtensionSpawnParams(params.mcpBridge, params.planBridge)
      });
    } catch (e) {
      if (e instanceof PiRpcSpawnError) {
        throw RequestError3.internalError({ code: e.code }, e.message);
      }
      throw e;
    }
    let state = null;
    try {
      state = await proc.getState();
    } catch {
      state = null;
    }
    const sessionId = typeof state?.sessionId === "string" ? state.sessionId : crypto.randomUUID();
    const sessionFile = typeof state?.sessionFile === "string" ? state.sessionFile : null;
    if (sessionFile) {
      this.store.upsert({ sessionId, cwd: params.cwd, sessionFile });
    }
    const session = new PiAcpSession({
      sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      proc,
      conn: params.conn,
      fileCommands: params.fileCommands ?? [],
      autoTitle: true,
      generateTitle: isTitleGenerationEnabled(),
      piCommand: params.piCommand,
      additionalDirectories: params.additionalDirectories ?? [],
      protocolVersion: params.protocolVersion ?? 1
    });
    this.sessions.set(sessionId, session);
    return session;
  }
  get(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) throw RequestError3.invalidParams(`Unknown sessionId: ${sessionId}`);
    return s;
  }
  /**
   * Used by session/load: create a session object bound to an existing sessionId/proc
   * if it isn't already registered.
   */
  getOrCreate(sessionId, params) {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    const session = new PiAcpSession({
      sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      proc: params.proc,
      conn: params.conn,
      fileCommands: params.fileCommands ?? [],
      autoTitle: false,
      generateTitle: isTitleGenerationEnabled(),
      piCommand: params.piCommand,
      additionalDirectories: params.additionalDirectories ?? [],
      protocolVersion: params.protocolVersion ?? 1
    });
    this.sessions.set(sessionId, session);
    return session;
  }
};
var PiAcpSession = class _PiAcpSession {
  sessionId;
  cwd;
  mcpServers;
  additionalDirectories;
  startupInfo = null;
  startupInfoSent = false;
  initialTitlePending;
  lastPublishedTitle;
  titleUpdateQueue = Promise.resolve();
  // Titles: a first-prompt placeholder keeps the thread named while it runs, then
  // one turn-end request turns the first prompt and answer into a title.
  titleSource = "none";
  titleGenerationAttempted = false;
  titleGenerationInFlight = false;
  assignedTitles = /* @__PURE__ */ new Set();
  titleAbort = new AbortController();
  titleGenerator;
  piCommand;
  disposed = false;
  terminalError = null;
  /** The session was closed or its pi process exited; it takes no more prompts. */
  get isClosed() {
    return this.disposed || this.terminalError !== null;
  }
  // Inputs for the title request: the session's opening message and the assistant
  // text of the turn that just settled.
  firstPromptText = null;
  turnAssistantText = "";
  proc;
  conn;
  fileCommands;
  protocolVersion;
  // Used to map abort semantics to ACP stopReason.
  // Applies to the currently running turn.
  cancelRequested = false;
  // Steers whose RPC has not answered yet. pi queues steering messages asynchronously, so a
  // cancel has to let them land before `clear_queue`, or the queue misses them.
  steersInFlight = /* @__PURE__ */ new Set();
  // Current in-flight turn (if any). Additional prompts are queued.
  pendingTurn = null;
  // A run pi started on its own (e.g. from a hook) that no prompt owns. It still takes steers and
  // blocks the next queued prompt, but has no ACP response to settle.
  untrackedRun = false;
  turnQueue = [];
  // Track tool call statuses and ensure they are monotonic (pending -> in_progress -> completed).
  // Some pi events can arrive out of order (e.g. late toolcall_* deltas after execution starts),
  // and clients may hide progress if we ever downgrade back to `pending`.
  currentToolCalls = /* @__PURE__ */ new Map();
  // Tool calls from the plan bridge are rendered as ACP `plan` updates, not as tool calls.
  planToolCallIds = /* @__PURE__ */ new Set();
  // Stable id for the assistant message currently streaming. ACP clients use a
  // change in `messageId` to know a new message started.
  currentMessageId = null;
  lastAssistantMessageId = null;
  // pi can emit multiple `turn_end` and `agent_end` events for a single user prompt
  // when retry, compaction, or queued continuations run. The session-level prompt
  // completes only when `agent_settled` is emitted.
  inAgentLoop = false;
  // For ACP diff support: capture file contents before edit/write mutations,
  // then emit ToolCallContent {type:"diff"}. Compatible structured edit/write
  // events may need to be implemented in pi in the future.
  fileSnapshots = /* @__PURE__ */ new Map();
  fileMutationToolCallIds = /* @__PURE__ */ new Set();
  bashToolCallIds = /* @__PURE__ */ new Set();
  bashOutputSnapshots = /* @__PURE__ */ new Map();
  // Calls pi has started but not yet produced output for, and those a dialog is gating. pi's UI
  // requests carry no tool call id, so this is how a started call is tied to the open dialog.
  toolCallsAwaitingOutput = /* @__PURE__ */ new Set();
  toolCallsHeldByDialog = /* @__PURE__ */ new Set();
  openExtensionDialogs = 0;
  // Ensure `session/update` notifications are sent in order and can be awaited
  // before completing a `session/prompt` request.
  lastEmit = Promise.resolve();
  emitQueueDepth = 0;
  deliveryLatencyMs = null;
  deltaBuffer = null;
  deltaFlushTimer = null;
  static deltaFlushMinMs = 100;
  static deltaFlushMaxMs = 250;
  static deltaFlushMaxChars = 16 * 1024;
  // Late reasoning often trails the answer, and sending the answer text first splits the
  // thought block in the client. Hold answer text briefly so a trailing thought keeps its place.
  answerHoldMs = answerHoldMsFromEnv();
  messageHasThinking = false;
  answerShown = false;
  heldAnswer = "";
  heldAnswerIndex;
  heldAnswerSince = 0;
  answerHoldTimer = null;
  lastUsage = null;
  usageRequest = null;
  constructor(opts) {
    this.sessionId = opts.sessionId;
    this.cwd = opts.cwd;
    this.mcpServers = opts.mcpServers;
    this.additionalDirectories = opts.additionalDirectories ?? [];
    this.proc = opts.proc;
    this.conn = opts.conn;
    this.fileCommands = opts.fileCommands ?? [];
    this.initialTitlePending = opts.autoTitle ?? false;
    this.piCommand = opts.piCommand;
    this.titleGenerator = opts.generateTitle ?? true ? opts.titleGenerator ?? generateSessionTitle : null;
    this.protocolVersion = opts.protocolVersion ?? 1;
    this.proc.onEvent((ev) => this.handlePiEvent(ev));
    this.proc.onExit((error) => {
      this.terminalError = error;
      this.failUnfinishedToolCalls();
      const turn = this.pendingTurn;
      this.pendingTurn = null;
      this.inAgentLoop = false;
      if (!turn) return;
      if (this.cancelRequested) {
        turn.resolve("cancelled");
        return;
      }
      const failure = toPromptError(error);
      turn.reject(failure);
      for (const queued of this.turnQueue.splice(0)) queued.reject(failure);
    });
  }
  /** Stop background work (title generation) before the pi process goes away. */
  dispose() {
    this.disposed = true;
    this.titleAbort.abort();
  }
  setStartupInfo(text) {
    this.startupInfo = text;
    this.startupInfoSent = false;
  }
  /**
   * Best-effort attempt to send startup info outside of a prompt turn.
   * Some clients (e.g. Zed) may only render agent messages once the UI is ready;
   * callers can invoke this shortly after session/new returns.
   */
  sendStartupInfoIfPending() {
    if (this.startupInfoSent || !this.startupInfo) return;
    this.startupInfoSent = true;
    this.emit({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: this.startupInfo }
    });
  }
  async prompt(message, images = [], title) {
    const expandedMessage = expandSlashCommand(message, this.fileCommands);
    const turnPromise = new Promise((resolve5, reject) => {
      const queued = { message: expandedMessage, images, title, resolve: resolve5, reject };
      if (this.pendingTurn || this.untrackedRun) {
        this.turnQueue.push(queued);
        this.emit({
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: `Queued message (position ${this.turnQueue.length}).`
          }
        });
        this.emit({
          sessionUpdate: "session_info_update",
          _meta: { piAcp: { queueDepth: this.turnQueue.length, running: true } }
        });
        return;
      }
      this.startTurn(queued);
    });
    return turnPromise;
  }
  /**
   * Execute a Pi extension command through RPC without waiting for `agent_settled`.
   * Extension handlers may run child agents and extension UI requests, but the parent
   * Pi session does not start an agent loop for the command itself, so the RPC response
   * is the authoritative completion boundary.
   */
  async runExtensionCommand(message) {
    if (this.pendingTurn) {
      throw RequestError3.invalidParams("Cannot start an extension command while an agent turn is running");
    }
    this.cancelRequested = false;
    this.emit({
      sessionUpdate: "session_info_update",
      _meta: {
        piAcp: { queueDepth: 0, running: true, extensionCommand: message.trim().split(/\s+/, 1)[0] }
      }
    });
    try {
      await this.proc.prompt(message, []);
      await this.flushEmits();
      await this.publishContextUsage();
      return this.cancelRequested ? "cancelled" : "end_turn";
    } catch (error) {
      const authError = maybeAuthRequiredError(error);
      if (authError) throw authError;
      return this.cancelRequested ? "cancelled" : "error";
    } finally {
      this.emit({
        sessionUpdate: "session_info_update",
        _meta: { piAcp: { queueDepth: 0, running: false } }
      });
      await this.flushEmits();
    }
  }
  /** Cancel in-flight work and give the turn a moment to settle before teardown. */
  async cancelForClose() {
    if (!this.pendingTurn) return;
    await this.cancel().catch(() => {
    });
    const deadline = Date.now() + 500;
    while (this.pendingTurn && Date.now() < deadline) {
      await new Promise((resolve5) => setTimeout(resolve5, 10));
    }
    await this.flushEmits();
  }
  // pi delivers steering messages sent while it is idle, or while a run is being cancelled, with the
  // next prompt, so only a run pi hasn't finished takes them.
  get isRunning() {
    if (this.cancelRequested) return false;
    return this.untrackedRun || this.pendingTurn !== null && !this.pendingTurn.piSettled;
  }
  /** Inject a message into the running turn. Callers must check `isRunning` first. */
  async steer(message, images = []) {
    const steer = this.proc.steer(message, images);
    this.steersInFlight.add(steer);
    try {
      await steer;
    } finally {
      this.steersInFlight.delete(steer);
    }
  }
  async cancel() {
    this.cancelRequested = true;
    if (this.turnQueue.length) {
      const queued = this.turnQueue.splice(0, this.turnQueue.length);
      for (const t of queued) t.resolve("cancelled");
      this.emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Cleared queued prompts." }
      });
      this.emit({
        sessionUpdate: "session_info_update",
        _meta: { piAcp: { queueDepth: 0, running: Boolean(this.pendingTurn) || this.untrackedRun } }
      });
    }
    const steers = [...this.steersInFlight];
    const clear = () => this.proc.clearQueue().catch(() => {
    });
    const cleared = steers.length ? Promise.allSettled(steers).then(clear) : this.pendingTurn || this.untrackedRun ? clear() : void 0;
    await Promise.all([cleared, this.proc.abort()]);
  }
  wasCancelRequested() {
    return this.cancelRequested;
  }
  async setSessionName(name) {
    return this.enqueueTitleUpdate(async () => {
      this.titleSource = "fixed";
      this.assignedTitles.add(name);
      this.titleAbort.abort();
      await this.proc.setSessionName(name);
      this.publishTitle(name);
    });
  }
  /**
   * Publish the title stored with an existing session (session/load, /resume).
   * Restored titles are treated as fixed so a new turn cannot rename them.
   */
  async restoreTitle(title) {
    this.titleSource = "fixed";
    this.assignedTitles.add(title);
    this.titleAbort.abort();
    await this.publishTitle(title, null);
  }
  enqueueTitleUpdate(update) {
    const result = this.titleUpdateQueue.then(update);
    this.titleUpdateQueue = result.catch(() => {
    });
    return result;
  }
  publishTitle(title, updatedAt = (/* @__PURE__ */ new Date()).toISOString()) {
    if (this.lastPublishedTitle === title) return this.lastEmit;
    this.lastPublishedTitle = title;
    this.emit({
      sessionUpdate: "session_info_update",
      title,
      ...updatedAt ? { updatedAt } : {}
    });
    return this.lastEmit;
  }
  async maybeAutoTitle(title) {
    if (!this.initialTitlePending || !title) return;
    this.initialTitlePending = false;
    try {
      await this.enqueueTitleUpdate(async () => {
        const state = await this.proc.getState();
        const currentTitle = typeof state?.sessionName === "string" ? state.sessionName.trim() : "";
        if (currentTitle) {
          this.titleSource = "fixed";
          this.publishTitle(currentTitle);
          return;
        }
        if (this.lastPublishedTitle) return;
        this.assignedTitles.add(title);
        await this.proc.setSessionName(title);
        this.titleSource = "placeholder";
        this.publishTitle(title);
      });
    } catch {
    }
  }
  /**
   * Title the session once, after its first turn settles and after the stop
   * reason is delivered. The input is the first prompt plus that turn's answer;
   * a cancelled or failed turn passes an empty answer so the prompt still names
   * the session. A failed request keeps the placeholder and is not retried.
   */
  maybeGenerateTitle(reason) {
    if (!this.titleGenerator || this.disposed) return;
    if (this.titleSource === "fixed" || this.titleSource === "generated") return;
    if (this.titleGenerationInFlight || this.titleGenerationAttempted) return;
    if (!this.firstPromptText) return;
    this.titleGenerationAttempted = true;
    this.titleGenerationInFlight = true;
    const assistantText = reason === "end_turn" ? this.turnAssistantText : "";
    void this.runTitleGeneration(this.firstPromptText, assistantText).finally(() => {
      this.titleGenerationInFlight = false;
    });
  }
  async runTitleGeneration(userPrompt, assistantText) {
    const generator = this.titleGenerator;
    if (!generator) return;
    try {
      const model = await this.readSessionModel();
      if (this.isTitleStale()) return;
      const title = await generator({
        cwd: this.cwd,
        piCommand: this.piCommand,
        provider: model.provider,
        modelId: model.id,
        userPrompt,
        assistantText,
        signal: this.titleAbort.signal
      });
      const clean = title ? sanitizeGeneratedTitle(title) : null;
      if (!clean || this.disposed) return;
      await this.enqueueTitleUpdate(async () => {
        if (this.titleSource === "fixed" || this.titleSource === "generated") return;
        this.assignedTitles.add(clean);
        await this.proc.setSessionName(clean);
        this.titleSource = "generated";
        this.publishTitle(clean);
      });
    } catch {
    }
  }
  isTitleStale() {
    return this.disposed || this.titleSource === "fixed" || this.titleSource === "generated";
  }
  async readSessionModel() {
    try {
      const state = await this.proc.getState();
      const provider = typeof state?.model?.provider === "string" ? state.model.provider : void 0;
      const id = typeof state?.model?.id === "string" ? state.model.id : void 0;
      return { provider, id };
    } catch {
      return {};
    }
  }
  ensureMessageId() {
    if (!this.currentMessageId) {
      this.currentMessageId = crypto.randomUUID();
      this.lastAssistantMessageId = this.currentMessageId;
    }
    return this.currentMessageId;
  }
  emitState(state, stopReason) {
    if (this.protocolVersion !== 2) return;
    this.emit({
      sessionUpdate: "state_update",
      state,
      ...stopReason ? { stopReason } : {}
    });
  }
  /** Id of the most recent assistant message, for ACP v2 prompt responses. */
  get lastMessageId() {
    return this.lastAssistantMessageId;
  }
  emitImmediate(update) {
    if (this.disposed) return;
    this.emitQueueDepth += 1;
    this.lastEmit = this.lastEmit.then(async () => {
      if (this.disposed) return;
      const startedAt = Date.now();
      await this.conn.sessionUpdate({
        sessionId: this.sessionId,
        update
      });
      const elapsed = Date.now() - startedAt;
      this.deliveryLatencyMs = this.deliveryLatencyMs === null ? elapsed : this.deliveryLatencyMs * 0.75 + elapsed * 0.25;
    }).catch(() => {
    }).finally(() => {
      this.emitQueueDepth = Math.max(0, this.emitQueueDepth - 1);
    });
  }
  deltaFlushDelayMs() {
    const pressure = Math.max(this.emitQueueDepth, Math.ceil((this.deliveryLatencyMs ?? 0) / 20));
    return Math.min(_PiAcpSession.deltaFlushMaxMs, _PiAcpSession.deltaFlushMinMs * Math.max(1, pressure));
  }
  flushDeltaBuffer() {
    if (this.deltaFlushTimer) {
      clearTimeout(this.deltaFlushTimer);
      this.deltaFlushTimer = null;
    }
    const buffered = this.deltaBuffer;
    this.deltaBuffer = null;
    if (!buffered) return;
    this.emitImmediate({
      sessionUpdate: buffered.sessionUpdate,
      ...buffered.messageId ? { messageId: buffered.messageId } : {},
      content: { type: "text", text: buffered.text }
    });
  }
  emitDelta(sessionUpdate, text, messageId) {
    if (!text) return;
    if (this.deltaBuffer && (this.deltaBuffer.sessionUpdate !== sessionUpdate || this.deltaBuffer.messageId !== messageId)) {
      this.flushDeltaBuffer();
    }
    const block = { sessionUpdate, text: "", ...messageId ? { messageId } : {} };
    if (!this.deltaBuffer && !this.deltaFlushTimer && this.emitQueueDepth === 0) {
      this.emitImmediate({
        sessionUpdate,
        ...messageId ? { messageId } : {},
        content: { type: "text", text }
      });
      this.deltaFlushTimer = setTimeout(() => this.flushDeltaBuffer(), this.deltaFlushDelayMs());
      return;
    }
    if (!this.deltaBuffer) this.deltaBuffer = block;
    this.deltaBuffer.text += text;
    if (this.deltaBuffer.text.length >= _PiAcpSession.deltaFlushMaxChars) {
      this.flushDeltaBuffer();
      return;
    }
    if (!this.deltaFlushTimer) {
      this.deltaFlushTimer = setTimeout(() => this.flushDeltaBuffer(), this.deltaFlushDelayMs());
    }
  }
  emit(update) {
    this.flushDeltaBuffer();
    this.emitImmediate(update);
  }
  async flushEmits() {
    this.flushDeltaBuffer();
    await this.lastEmit;
  }
  /** Sends held answer text. Once any answer text is shown, the rest of the message streams directly. */
  releaseAnswer() {
    if (this.answerHoldTimer) clearTimeout(this.answerHoldTimer);
    this.answerHoldTimer = null;
    this.heldAnswerIndex = void 0;
    const text = this.heldAnswer;
    this.heldAnswer = "";
    if (!text) return;
    this.answerShown = true;
    this.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  }
  holdAnswer() {
    if (this.answerHoldTimer) clearTimeout(this.answerHoldTimer);
    const left = this.heldAnswerSince + 5 * this.answerHoldMs - Date.now();
    this.answerHoldTimer = setTimeout(() => this.releaseAnswer(), Math.max(0, Math.min(this.answerHoldMs, left)));
  }
  /**
   * Best-effort: publish the real pi context-window occupancy as ACP `usage_update`.
   * Queued updates are flushed even when the stats query fails or times out, so callers
   * can await this before resolving `session/prompt`.
   */
  async publishContextUsage() {
    try {
      if (typeof this.proc.getSessionStats === "function") {
        const update = toUsageUpdate(await this.proc.getSessionStats(SESSION_STATS_TIMEOUT_MS));
        if (update?.sessionUpdate === "usage_update") {
          const key = JSON.stringify(update);
          if (key !== this.lastUsage) {
            this.lastUsage = key;
            this.emit(update);
          }
        }
      }
    } catch {
    }
    await this.flushEmits();
  }
  /**
   * Fetch fresh stats and publish them if they changed. Runs as each message of a turn ends, so
   * clients see usage grow with each prompt, response and tool result; pi persists a message
   * before its `message_end` reaches us, so the stats include it. One request runs at a time.
   */
  refreshContextUsage() {
    this.usageRequest ??= this.publishContextUsage().finally(() => {
      this.usageRequest = null;
    });
    return this.usageRequest;
  }
  async settleTurn(expected, handled = false) {
    if (expected && this.pendingTurn !== expected) return;
    if (handled && expected?.modelStarted) return;
    await this.publishContextUsage();
    if (expected && this.pendingTurn !== expected) return;
    if (handled && expected?.modelStarted) return;
    const turn = this.pendingTurn;
    const reason = this.cancelRequested ? "cancelled" : turn?.completionReason ?? "end_turn";
    const hadTurn = turn !== null;
    if (hadTurn) {
      this.emitState("idle", reason);
      await this.flushEmits();
    }
    this.pendingTurn = null;
    this.inAgentLoop = false;
    if (turn) {
      if (turn.error !== void 0 && !this.cancelRequested) {
        turn.reject(turn.error);
        for (const queued of this.turnQueue.splice(0)) queued.reject(turn.error);
      } else {
        turn.resolve(reason);
      }
    }
    if (hadTurn) this.maybeGenerateTitle(reason);
    this.startNextQueuedTurn();
  }
  startNextQueuedTurn() {
    const next = this.turnQueue.shift();
    if (next) {
      this.emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Starting queued message. (${this.turnQueue.length} remaining)` }
      });
      this.startTurn(next);
    } else {
      this.emit({
        sessionUpdate: "session_info_update",
        _meta: { piAcp: { queueDepth: 0, running: false } }
      });
    }
  }
  emitBashToolCall(params) {
    this.bashToolCallIds.add(params.toolCallId);
    this.emit({
      sessionUpdate: params.sessionUpdate,
      toolCallId: params.toolCallId,
      title: bashCommand(params.args) ?? params.toolName,
      kind: "execute",
      status: params.status,
      locations: params.locations,
      ...params.includeTerminal ? { content: bashTerminalContent(params.toolCallId) } : {},
      ...params.includeTerminal ? { _meta: bashTerminalInfoMeta(params.toolCallId, this.cwd) } : {}
    });
  }
  emitBashOutputUpdate(params) {
    const text = bashResultText(params.result);
    const previous = this.bashOutputSnapshots.get(params.toolCallId) ?? "";
    const delta = bashOutputDelta(previous, text);
    this.bashOutputSnapshots.set(params.toolCallId, text);
    this.emit({
      sessionUpdate: "tool_call_update",
      toolCallId: params.toolCallId,
      status: params.status,
      _meta: {
        ...delta ? bashTerminalOutputMeta(params.toolCallId, delta) : {},
        ...params.status === "completed" || params.status === "failed" ? bashTerminalExitMeta(params.toolCallId, bashExitCode(params.result, Boolean(params.isError))) : {}
      }
    });
  }
  /**
   * A call whose stream was aborted or failed is never executed, so pi sends no
   * tool_execution_end for it. Close such calls once the run is over, or the client
   * keeps showing them as running.
   */
  failUnfinishedToolCalls() {
    for (const toolCallId of [...this.currentToolCalls.keys()]) {
      this.emit({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
      this.cleanupToolCall(toolCallId);
    }
  }
  cleanupToolCall(toolCallId) {
    this.currentToolCalls.delete(toolCallId);
    this.toolCallsAwaitingOutput.delete(toolCallId);
    this.toolCallsHeldByDialog.delete(toolCallId);
    this.fileSnapshots.delete(toolCallId);
    this.fileMutationToolCallIds.delete(toolCallId);
    this.bashToolCallIds.delete(toolCallId);
    this.bashOutputSnapshots.delete(toolCallId);
  }
  startTurn(t) {
    this.cancelRequested = false;
    this.emitState("running");
    this.inAgentLoop = false;
    if (this.firstPromptText === null) this.firstPromptText = t.message.slice(0, TITLE_SOURCE_MAX_CHARS);
    this.turnAssistantText = "";
    const turn = {
      title: t.title,
      resolve: t.resolve,
      reject: t.reject,
      completionReason: "end_turn",
      modelStarted: false,
      piSettled: false
    };
    this.pendingTurn = turn;
    void this.maybeAutoTitle(t.title);
    this.emit({
      sessionUpdate: "session_info_update",
      _meta: { piAcp: { queueDepth: this.turnQueue.length, running: true } }
    });
    this.proc.prompt(t.message, t.images).then(
      (disposition) => {
        if (disposition === "handled") this.settleTurnGuarded(turn, true);
      },
      (err) => {
        if (this.disposed || this.pendingTurn !== turn) return;
        void this.flushEmits().finally(() => {
          if (this.disposed || this.pendingTurn !== turn) return;
          this.failUnfinishedToolCalls();
          if (this.cancelRequested) {
            this.pendingTurn = null;
            this.inAgentLoop = false;
            turn.resolve("cancelled");
            this.emit({
              sessionUpdate: "session_info_update",
              _meta: { piAcp: { queueDepth: this.turnQueue.length, running: false } }
            });
            return;
          }
          this.fail(toPromptError(err));
        });
      }
    );
  }
  /**
   * Reject the running turn with the client-visible error. Settling can start the next
   * queued turn; if that throws, fail the session loudly instead of stalling the queue.
   */
  fail(error) {
    if (this.disposed) return;
    const turn = this.pendingTurn;
    this.failUnfinishedToolCalls();
    this.pendingTurn = null;
    this.inAgentLoop = false;
    this.terminalError = error instanceof Error ? error : new Error(String(error));
    this.emit({
      sessionUpdate: "session_info_update",
      _meta: { piAcp: { queueDepth: this.turnQueue.length, running: false } }
    });
    if (!turn) return;
    turn.reject(this.terminalError);
    this.maybeGenerateTitle("error");
    for (const queued of this.turnQueue.splice(0)) queued.reject(this.terminalError);
  }
  settleTurnGuarded(turn, handled = false) {
    void this.settleTurn(turn, handled).catch((err) => this.fail(err));
  }
  handlePiEvent(ev) {
    const type = String(ev.type ?? "");
    if (type !== "message_update") this.releaseAnswer();
    switch (type) {
      case "message_start": {
        this.messageHasThinking = false;
        this.answerShown = false;
        break;
      }
      case "session_info_changed": {
        const name = ev.name;
        if (typeof name === "string" && !this.assignedTitles.has(name)) {
          this.titleSource = "fixed";
          this.titleAbort.abort();
        }
        if (typeof name === "string" || name === void 0) this.publishTitle(name ?? null);
        break;
      }
      case "message_update": {
        const ame = ev.assistantMessageEvent;
        if (ame?.type === "text_delta" && typeof ame.delta === "string") {
          this.turnAssistantText = (this.turnAssistantText + ame.delta).slice(-TITLE_SOURCE_MAX_CHARS);
          if (this.answerShown || !this.messageHasThinking || this.answerHoldMs === 0) {
            this.answerShown = true;
            this.emitDelta("agent_message_chunk", ame.delta, this.ensureMessageId());
          } else {
            if (!this.heldAnswer) {
              this.heldAnswerIndex = typeof ame.contentIndex === "number" ? ame.contentIndex : void 0;
              this.heldAnswerSince = Date.now();
            }
            this.heldAnswer += ame.delta;
            if (!this.answerHoldTimer) this.holdAnswer();
          }
          break;
        }
        if (ame?.type === "thinking_delta" && typeof ame.delta === "string") {
          this.messageHasThinking = true;
          const newBlock = typeof ame.contentIndex === "number" && this.heldAnswerIndex !== void 0 && ame.contentIndex > this.heldAnswerIndex;
          if (newBlock) this.releaseAnswer();
          this.emitDelta("agent_thought_chunk", ame.delta, this.ensureMessageId());
          if (this.answerHoldTimer) this.holdAnswer();
          break;
        }
        if (ame?.type === "toolcall_start" || ame?.type === "toolcall_delta" || ame?.type === "toolcall_end") {
          this.releaseAnswer();
          const toolCall = (
            // pi sometimes includes the tool call directly on the event
            ame?.toolCall ?? // ...and always includes it in the partial assistant message at contentIndex
            ame?.partial?.content?.[ame?.contentIndex ?? 0] ?? // pi >= 0.84 drops `partial`; its toolcall_start names the call at the top level.
            (ame.type === "toolcall_start" ? { id: ame.id, name: ame.toolName } : void 0)
          );
          const toolCallId = String(toolCall?.id ?? "");
          const toolName = String(toolCall?.name ?? "tool");
          if (toolCallId) {
            const rawInput = toolCall?.arguments && typeof toolCall.arguments === "object" ? toolCall.arguments : (() => {
              const s = String(toolCall?.partialArgs ?? "");
              if (!s) return void 0;
              try {
                return JSON.parse(s);
              } catch {
                return { partialArgs: s };
              }
            })();
            const locations = ame.type === "toolcall_end" ? toToolCallLocations(toolName, rawInput, this.cwd) : void 0;
            const existingStatus = this.currentToolCalls.get(toolCallId);
            const status = existingStatus ?? "pending";
            if (isBashTool(toolName)) {
              if (!existingStatus) this.currentToolCalls.set(toolCallId, "pending");
              this.emitBashToolCall({
                sessionUpdate: existingStatus ? "tool_call_update" : "tool_call",
                toolCallId,
                toolName,
                args: rawInput,
                status,
                locations,
                includeTerminal: !existingStatus
              });
            } else if (!existingStatus) {
              this.currentToolCalls.set(toolCallId, "pending");
              this.emit({
                sessionUpdate: "tool_call",
                toolCallId,
                title: toolName,
                kind: toToolKind(toolName),
                status,
                locations,
                rawInput
              });
            } else {
              this.emit({
                sessionUpdate: "tool_call_update",
                toolCallId,
                status,
                locations,
                rawInput
              });
            }
          }
          break;
        }
        break;
      }
      case "message_end": {
        this.currentMessageId = null;
        const message = ev.message;
        if (message && typeof message === "object" && message.role === "assistant" && this.pendingTurn) {
          const reason = stringProp(message, "stopReason");
          this.pendingTurn.completionReason = reason === "length" ? "max_tokens" : "end_turn";
          if (reason === "error") this.pendingTurn.error = toPromptError(stringProp(message, "errorMessage"));
          else if (reason === "aborted") this.cancelRequested = true;
          else if (reason) this.pendingTurn.error = void 0;
        }
        void this.refreshContextUsage();
        if (message?.role !== "custom" || message?.display === false) break;
        const text = typeof message.content === "string" ? message.content : "";
        const details = message.details;
        if (!text && !details) break;
        this.emit({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
          _meta: {
            piAcp: {
              customType: typeof message.customType === "string" ? message.customType : null,
              details: details ?? null
            }
          }
        });
        break;
      }
      case "tool_execution_start": {
        this.currentMessageId = null;
        const toolCallId = String(ev.toolCallId ?? crypto.randomUUID());
        const toolName = String(ev.toolName ?? "tool");
        const args = ev.args;
        this.toolCallsAwaitingOutput.add(toolCallId);
        let line;
        if (toolName === "todo") {
          const planUpdate = planFromTodoArgs(args);
          if (planUpdate) this.emit(planUpdate);
          this.planToolCallIds.add(toolCallId);
          this.currentToolCalls.set(toolCallId, "in_progress");
          break;
        }
        if (isBashTool(toolName)) {
          const locations2 = toToolCallLocations(toolName, args, this.cwd);
          const existingStatus = this.currentToolCalls.get(toolCallId);
          this.currentToolCalls.set(toolCallId, "in_progress");
          this.emitBashToolCall({
            sessionUpdate: existingStatus ? "tool_call_update" : "tool_call",
            toolCallId,
            toolName,
            args,
            status: "in_progress",
            locations: locations2,
            includeTerminal: !existingStatus
          });
          break;
        }
        const isFileMutation = toolName === "edit" || toolName === "write";
        let snapshotOldText;
        if (isFileMutation) {
          this.fileMutationToolCallIds.add(toolCallId);
          const p = getToolPath(args);
          if (p) {
            try {
              const abs = isAbsolute(p) ? p : resolvePath(this.cwd, p);
              snapshotOldText = readFileSync4(abs, "utf8");
              this.fileSnapshots.set(toolCallId, { path: p, oldText: snapshotOldText });
              if (toolName === "edit") {
                for (const needle of getEditOldTexts(args)) {
                  line = findUniqueLineNumber(snapshotOldText, needle);
                  if (typeof line === "number") break;
                }
              }
            } catch {
              snapshotOldText = null;
              this.fileSnapshots.set(toolCallId, { path: p, oldText: null });
            }
          }
        }
        const locations = toToolCallLocations(toolName, args, this.cwd, line);
        if (!this.currentToolCalls.has(toolCallId)) {
          this.currentToolCalls.set(toolCallId, "in_progress");
          this.emit({
            sessionUpdate: "tool_call",
            toolCallId,
            title: toolName,
            kind: toToolKind(toolName),
            status: "in_progress",
            locations,
            rawInput: args
          });
        } else {
          this.currentToolCalls.set(toolCallId, "in_progress");
          this.emit({
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "in_progress",
            locations,
            rawInput: args
          });
        }
        break;
      }
      case "tool_execution_update": {
        const toolCallId = String(ev.toolCallId ?? "");
        if (!toolCallId) break;
        this.toolCallsAwaitingOutput.delete(toolCallId);
        this.toolCallsHeldByDialog.delete(toolCallId);
        if (this.currentToolCalls.has(toolCallId)) this.currentToolCalls.set(toolCallId, "in_progress");
        const partial = ev.partialResult;
        if (this.bashToolCallIds.has(toolCallId)) {
          this.emitBashOutputUpdate({ toolCallId, status: "in_progress", result: partial });
          break;
        }
        const text = this.fileMutationToolCallIds.has(toolCallId) ? "" : toolResultToText(partial);
        this.emit({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "in_progress",
          content: text ? [{ type: "content", content: { type: "text", text } }] : void 0,
          ...this.fileMutationToolCallIds.has(toolCallId) ? {} : { rawOutput: partial }
        });
        break;
      }
      case "tool_execution_end": {
        const toolCallId = String(ev.toolCallId ?? "");
        if (!toolCallId) break;
        const result = ev.result;
        const isError = Boolean(ev.isError);
        if (this.planToolCallIds.delete(toolCallId)) {
          this.cleanupToolCall(toolCallId);
          break;
        }
        if (this.bashToolCallIds.has(toolCallId)) {
          this.emitBashOutputUpdate({
            toolCallId,
            status: isError ? "failed" : "completed",
            result,
            isError
          });
          this.cleanupToolCall(toolCallId);
          break;
        }
        const text = toolResultToText(result);
        const snapshot = this.fileSnapshots.get(toolCallId);
        let content;
        let hasStructuredDiff = false;
        if (!isError && snapshot) {
          try {
            const abs = isAbsolute(snapshot.path) ? snapshot.path : resolvePath(this.cwd, snapshot.path);
            const newText = readFileSync4(abs, "utf8");
            if (snapshot.oldText === null || newText !== snapshot.oldText) {
              hasStructuredDiff = true;
              content = [
                {
                  type: "diff",
                  path: snapshot.path,
                  oldText: snapshot.oldText,
                  newText
                }
              ];
            }
          } catch {
          }
        }
        if (!content && !hasStructuredDiff && text) {
          content = [{ type: "content", content: { type: "text", text } }];
        }
        this.emit({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: isError ? "failed" : "completed",
          content,
          ...hasStructuredDiff ? {} : { rawOutput: result }
        });
        this.cleanupToolCall(toolCallId);
        break;
      }
      case "extension_error": {
        const source = stringProp(ev, "extensionPath") ?? "unknown";
        const error = stringProp(ev, "error") ?? "unknown error";
        const text = ev.event === "command" ? `/${source.replace(/^command:/, "")} failed: ${error}` : ev.event === "skill_expansion" ? `Skill "${source}" could not be loaded: ${error}` : `Extension "${source}" error: ${error}`;
        this.emit({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `

${text}

` },
          _meta: { piAcp: { notify: { level: "error" } } }
        });
        break;
      }
      case "extension_ui_request": {
        void this.handleExtensionUiRequest(ev).catch(() => {
          const id = stringProp(ev, "id");
          if (!id) {
            return;
          }
          void this.proc.sendExtensionUiResponse({ id, cancelled: true }).catch(() => {
          });
        });
        break;
      }
      case "auto_retry_start": {
        this.emit({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: formatAutoRetryMessage(ev) }
        });
        break;
      }
      case "auto_retry_end": {
        if (ev.success === false) {
          if (this.pendingTurn) {
            const reason = stringProp(ev, "finalError")?.trim();
            const error = toPromptError(reason || this.pendingTurn.error);
            const attempt = ev.attempt;
            this.pendingTurn.error = typeof attempt === "number" && Number.isSafeInteger(attempt) && attempt > 0 ? new RequestError3(
              error.code,
              `${error.message} (after ${attempt} ${attempt === 1 ? "retry" : "retries"})`,
              error.data
            ) : error;
          }
          break;
        }
        if (ev.success !== true) break;
        this.emit({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Retry finished, resuming." }
        });
        break;
      }
      case "auto_compaction_start":
      case "compaction_start": {
        if (ev.reason === "manual") break;
        this.emit({
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "Context nearing limit, running automatic compaction..."
          }
        });
        break;
      }
      case "auto_compaction_end":
      case "compaction_end": {
        if (ev.reason === "manual") break;
        if (ev.aborted === true) {
          if (this.pendingTurn) this.pendingTurn.error = toPromptError("Compaction was cancelled.");
          break;
        }
        if (typeof ev.errorMessage === "string" || ev.result === null) {
          if (this.pendingTurn) this.pendingTurn.error = toPromptError(ev.errorMessage);
          break;
        }
        if (!ev.result) break;
        this.emit({
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "Automatic compaction finished; context was summarized to continue the session."
          }
        });
        break;
      }
      case "agent_start": {
        this.inAgentLoop = true;
        if (this.pendingTurn && !this.pendingTurn.piSettled) this.pendingTurn.modelStarted = true;
        else {
          this.untrackedRun = true;
          if (!this.pendingTurn) this.cancelRequested = false;
        }
        break;
      }
      case "turn_end": {
        break;
      }
      case "agent_end": {
        this.inAgentLoop = false;
        break;
      }
      case "agent_settled": {
        this.failUnfinishedToolCalls();
        if (this.untrackedRun) {
          this.untrackedRun = false;
          if (!this.pendingTurn) this.startNextQueuedTurn();
        } else if (this.pendingTurn) {
          this.pendingTurn.piSettled = true;
          this.settleTurnGuarded(this.pendingTurn);
        }
        break;
      }
      default:
        break;
    }
  }
  /**
   * pi emits `tool_execution_start` before its `tool_call` hooks run, and its UI requests carry no
   * tool call id. While a dialog is open, show started calls that have produced no output yet as
   * `pending`, since one of them is likely waiting on that dialog. They resume as `in_progress`
   * only on approval; after a decline pi ends the gated call, so it stays `pending` until then.
   */
  async withToolCallsHeldForDialog(run) {
    this.openExtensionDialogs++;
    for (const toolCallId of this.toolCallsAwaitingOutput) {
      if (this.currentToolCalls.get(toolCallId) !== "in_progress") continue;
      this.toolCallsHeldByDialog.add(toolCallId);
      this.setToolCallStatus(toolCallId, "pending");
    }
    let approved = false;
    try {
      approved = await run();
    } finally {
      this.openExtensionDialogs--;
      if (approved && this.openExtensionDialogs === 0) {
        for (const toolCallId of this.toolCallsHeldByDialog) {
          if (this.currentToolCalls.get(toolCallId) === "pending") this.setToolCallStatus(toolCallId, "in_progress");
        }
      }
      if (this.openExtensionDialogs === 0) this.toolCallsHeldByDialog.clear();
    }
  }
  setToolCallStatus(toolCallId, status) {
    this.currentToolCalls.set(toolCallId, status);
    this.emit({ sessionUpdate: "tool_call_update", toolCallId, status });
  }
  async handleExtensionUiRequest(ev) {
    const id = stringProp(ev, "id");
    const method = stringProp(ev, "method");
    if (!id) {
      return;
    }
    if (method === "select") {
      await this.withToolCallsHeldForDialog(() => this.handleExtensionSelect(ev, id));
      return;
    }
    if (method === "confirm") {
      await this.withToolCallsHeldForDialog(() => this.handleExtensionConfirm(ev, id));
      return;
    }
    if (method === "input" || method === "editor") {
      this.emit({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `Pi ${method} UI request is not supported in ACP yet; cancelling it.`
        }
      });
      await this.proc.sendExtensionUiResponse({ id, cancelled: true });
      return;
    }
    if (method === "notify") {
      this.emit({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: stringProp(ev, "message") ?? "Pi notification" },
        _meta: { piAcp: { notify: { level: stringProp(ev, "notifyType") ?? "info" } } }
      });
      await this.proc.sendExtensionUiResponse({ id, cancelled: true });
      return;
    }
    await this.proc.sendExtensionUiResponse({ id, cancelled: true });
  }
  async handleExtensionSelect(ev, id) {
    const rawOptions = ev.options;
    const options = Array.isArray(rawOptions) ? rawOptions.map((option) => String(option)) : [];
    if (!options.length) {
      await this.proc.sendExtensionUiResponse({ id, cancelled: true });
      return false;
    }
    const permissionOptions = options.map((name, index2) => ({
      optionId: `${CHOICE_OPTION_PREFIX}${index2}`,
      name,
      kind: toPermissionOptionKind(name)
    }));
    const selected = await this.requestExtensionPermission(id, ev, permissionOptions);
    if (selected === null) {
      return false;
    }
    const selectedOptionId = selected.outcome.outcome === "selected" ? selected.outcome.optionId : null;
    const index = selectedOptionId === null ? null : optionIndex(selectedOptionId);
    const value = index === null ? null : options.at(index) ?? null;
    await this.proc.sendExtensionUiResponse(value === null ? { id, cancelled: true } : { id, value });
    return index !== null && permissionOptions[index]?.kind === "allow_once";
  }
  async handleExtensionConfirm(ev, id) {
    const selected = await this.requestExtensionPermission(id, ev, CONFIRM_PERMISSION_OPTIONS);
    if (selected === null) {
      return false;
    }
    if (selected.outcome.outcome === "cancelled") {
      await this.proc.sendExtensionUiResponse({ id, cancelled: true });
      return false;
    }
    const confirmed = selected.outcome.optionId === "yes";
    await this.proc.sendExtensionUiResponse({ id, confirmed });
    return confirmed;
  }
  async requestExtensionPermission(id, ev, options) {
    try {
      return await this.conn.requestPermission({
        sessionId: this.sessionId,
        toolCall: extensionUiToolCall(id, ev),
        options
      });
    } catch {
      await this.proc.sendExtensionUiResponse({ id, cancelled: true });
      return null;
    }
  }
};
function extensionUiToolCall(id, ev) {
  const method = stringProp(ev, "method") ?? "ui";
  const title = stringProp(ev, "title") ?? `Pi ${method}`;
  const rawInput = { method };
  for (const key of EXTENSION_UI_RAW_INPUT_KEYS) {
    if (Object.hasOwn(ev, key)) rawInput[key] = ev[key];
  }
  return {
    toolCallId: `pi-ui-${id}`,
    title,
    kind: "other",
    status: "pending",
    rawInput
  };
}
function stringProp(source, key) {
  const value = source[key];
  return typeof value === "string" ? value : null;
}
function optionIndex(optionId) {
  if (!optionId.startsWith(CHOICE_OPTION_PREFIX)) {
    return null;
  }
  const rawIndex = optionId.slice(CHOICE_OPTION_PREFIX.length);
  if (!rawIndex) {
    return null;
  }
  const index = Number(rawIndex);
  return Number.isSafeInteger(index) && index >= 0 && String(index) === rawIndex ? index : null;
}
function formatAutoRetryMessage(ev) {
  const attempt = Number(ev.attempt);
  const maxAttempts = Number(ev.maxAttempts);
  const delayMs = Number(ev.delayMs);
  if (!Number.isFinite(attempt) || !Number.isFinite(maxAttempts) || !Number.isFinite(delayMs)) {
    return "Retrying...";
  }
  let delaySeconds = Math.round(delayMs / 1e3);
  if (delayMs > 0 && delaySeconds === 0) delaySeconds = 1;
  return `Retrying (attempt ${attempt}/${maxAttempts}, waiting ${delaySeconds}s)...`;
}
function toToolKind(toolName) {
  switch (toolName) {
    case "read":
      return "read";
    case "write":
    case "edit":
      return "edit";
    case "bash":
      return "execute";
    default:
      return "other";
  }
}

// src/acp/plan-bridge.ts
import { mkdtempSync as mkdtempSync3, rmSync as rmSync3, writeFileSync as writeFileSync4 } from "fs";
import { tmpdir as tmpdir3 } from "os";
import { join as join6 } from "path";
function isPlanToolEnabled() {
  const raw = process.env.PI_ACP_PLAN_TOOL;
  if (raw === void 0) return true;
  return !["0", "false", "off", "no"].includes(raw.trim().toLowerCase());
}
function createPlanBridge() {
  if (!isPlanToolEnabled()) return null;
  const dir = mkdtempSync3(join6(tmpdir3(), "pi-acp-plan-"));
  const extensionPath = join6(dir, "plan-tool.js");
  writeFileSync4(extensionPath, PLAN_TOOL_SOURCE, "utf-8");
  return { dir, extensionPath };
}
function disposePlanBridge(bridge) {
  if (!bridge) return;
  try {
    rmSync3(bridge.dir, { recursive: true, force: true });
  } catch {
  }
}
var PLAN_TOOL_SOURCE = `const todoParameters = {
  type: "object",
  properties: {
    todos: {
      type: "array",
      description: "The complete todo list, in order. Always send every item, not a delta.",
      items: {
        type: "object",
        properties: {
          content: { type: "string", description: "What needs to be done" },
          status: { type: "string", enum: ["pending", "in_progress", "completed"] },
          priority: { type: "string", enum: ["high", "medium", "low"] }
        },
        required: ["content", "status"],
        additionalProperties: false
      }
    }
  },
  required: ["todos"],
  additionalProperties: false
}

export default function registerPlanTool(pi) {
  pi.registerTool({
    name: "todo",
    label: "Todo",
    description:
      "Record or update the task plan for the current session. Call it before starting a multi-step task and after finishing each step. Always send the complete list.",
    parameters: todoParameters,
    async execute(_toolCallId, params) {
      const todos = Array.isArray(params?.todos) ? params.todos : []
      const done = todos.filter(todo => todo?.status === "completed").length
      return {
        content: [{ type: "text", text: "Plan updated: " + done + "/" + todos.length + " completed." }],
        details: { todos }
      }
    }
  })
}
`;

// src/acp/mcp.ts
var VALID_SERVER_NAME = /^[A-Za-z0-9_-]+$/;
function planPiMcpServers(servers) {
  const plan = { servers: [], skipped: [] };
  const seen = /* @__PURE__ */ new Set();
  for (const server of servers ?? []) {
    const name = typeof server?.name === "string" ? server.name.trim() : "";
    if (!name) {
      plan.skipped.push({ name: "(unnamed)", reason: "missing name" });
      continue;
    }
    if (!VALID_SERVER_NAME.test(name)) {
      plan.skipped.push({ name, reason: 'pi allows only letters, digits, "-" and "_" in server names' });
      continue;
    }
    const key = name.replace(/-/gu, "_");
    if (seen.has(key)) {
      plan.skipped.push({ name, reason: 'duplicate name after pi normalizes "-" and "_"' });
      continue;
    }
    if ("command" in server && typeof server.command === "string" && server.command.trim()) {
      seen.add(key);
      plan.servers.push({
        name,
        config: {
          command: server.command,
          args: Array.isArray(server.args) ? [...server.args] : [],
          ...server.env?.length ? { env: envToRecord(server.env) } : {}
        }
      });
      continue;
    }
    if ("url" in server && typeof server.url === "string" && server.url.trim()) {
      if (server.type === "sse") {
        plan.skipped.push({ name, reason: "pi does not support the legacy SSE transport" });
        continue;
      }
      seen.add(key);
      plan.servers.push({
        name,
        config: {
          url: server.url,
          ...server.headers?.length ? { headers: headersToRecord(server.headers) } : {}
        }
      });
      continue;
    }
    plan.skipped.push({ name, reason: "unsupported transport (ACP-proxied MCP servers have no pi equivalent)" });
  }
  return plan;
}
function envToRecord(env) {
  const out = {};
  for (const entry of env) {
    if (entry?.name) out[entry.name] = entry.value ?? "";
  }
  return out;
}
function headersToRecord(headers) {
  return envToRecord(headers);
}

// src/acp/pi-sessions.ts
import { readdirSync as readdirSync2, readFileSync as readFileSync5, statSync, openSync, readSync, closeSync, existsSync as existsSync3 } from "fs";
import { join as join7, resolve as resolve3, isAbsolute as isAbsolute2 } from "path";

// src/acp/translate/prompt.ts
function promptToSessionTitle(blocks) {
  const normalized = blocks.filter((block) => block.type === "text").map((block) => block.text).join(" ").replace(/\s+/gu, " ").trim();
  if (!normalized) return null;
  return Array.from(normalized).slice(0, 80).join("");
}
function promptToPiMessage(blocks) {
  let message = "";
  const images = [];
  for (const b of blocks) {
    switch (b.type) {
      case "text":
        message += b.text;
        break;
      case "resource_link":
        message += `
[Context] ${b.uri}`;
        break;
      case "image": {
        images.push({
          type: "image",
          mimeType: b.mimeType,
          data: b.data
        });
        break;
      }
      case "resource": {
        const r = b.resource;
        const uri = typeof r?.uri === "string" ? r.uri : "(unknown)";
        if (typeof r?.text === "string") {
          const mime = typeof r?.mimeType === "string" ? r.mimeType : "text/plain";
          message += `
[Embedded Context] ${uri} (${mime})
${r.text}`;
        } else if (typeof r?.blob === "string") {
          const mime = typeof r?.mimeType === "string" ? r.mimeType : "application/octet-stream";
          const bytes = Buffer.byteLength(r.blob, "base64");
          message += `
[Embedded Context] ${uri} (${mime}, ${bytes} bytes)`;
        } else {
          message += `
[Embedded Context] ${uri}`;
        }
        break;
      }
      case "audio": {
        const bytes = Buffer.byteLength(b.data, "base64");
        message += `
[Audio] (${b.mimeType}, ${bytes} bytes) not supported by pi-acp`;
        break;
      }
      default:
        break;
    }
  }
  return { message, images };
}

// src/acp/pi-sessions.ts
var DEFAULT_TAIL_BYTES = 256 * 1024;
var DEFAULT_HEAD_BYTES = 64 * 1024;
function readSessionDirFromSettings(agentDir) {
  const settingsPath = join7(agentDir, "settings.json");
  try {
    if (!existsSync3(settingsPath)) return null;
    const raw = readFileSync5(settingsPath, "utf8");
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const sessionDir = data.sessionDir;
    if (typeof sessionDir !== "string" || !sessionDir.trim()) return null;
    const dir = expandHome(sessionDir);
    return isAbsolute2(dir) ? dir : resolve3(agentDir, dir);
  } catch {
    return null;
  }
}
function getPiSessionsDir() {
  const agentDir = getAgentDir();
  return readSessionDirFromSettings(agentDir) ?? join7(agentDir, "sessions");
}
function walkJsonlFiles(dir, out) {
  let entries;
  try {
    entries = readdirSync2(dir, { withFileTypes: true, encoding: "utf8" });
  } catch {
    return;
  }
  for (const e of entries) {
    const name = typeof e.name === "string" ? e.name : String(e.name);
    const p = join7(dir, name);
    if (e.isDirectory()) walkJsonlFiles(p, out);
    else if (e.isFile() && name.endsWith(".jsonl")) out.push(p);
  }
}
function readFirstLine(path) {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(DEFAULT_HEAD_BYTES);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n <= 0) return null;
    const s = buf.subarray(0, n).toString("utf-8");
    const idx = s.indexOf("\n");
    return idx === -1 ? s.trim() : s.slice(0, idx).trim();
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
    }
  }
}
function readTail(path, tailBytes = DEFAULT_TAIL_BYTES) {
  const st = statSync(path);
  const start = Math.max(0, st.size - tailBytes);
  const len = st.size - start;
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(len);
    const n = readSync(fd, buf, 0, buf.length, start);
    return buf.subarray(0, n).toString("utf-8");
  } finally {
    try {
      closeSync(fd);
    } catch {
    }
  }
}
function parseSessionHeader(firstLine) {
  try {
    const obj = JSON.parse(firstLine);
    if (obj?.type !== "session") return null;
    const sessionId = typeof obj?.id === "string" ? obj.id : null;
    const cwd = typeof obj?.cwd === "string" ? obj.cwd : null;
    if (!sessionId || !cwd) return null;
    return { sessionId, cwd };
  } catch {
    return null;
  }
}
function pickTitleFromTail(tail) {
  const lines = tail.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj?.type === "session_info" && typeof obj?.name === "string") {
        return obj.name.trim();
      }
    } catch {
    }
  }
  return null;
}
function scanSessionInfoNameFromFile(path) {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(256 * 1024);
    let leftover = "";
    let offset = 0;
    let lastName = null;
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, offset);
      if (n <= 0) break;
      offset += n;
      const chunk = leftover + buf.subarray(0, n).toString("utf8");
      const lines = chunk.split(/\r?\n/);
      leftover = lines.pop() ?? "";
      for (const line0 of lines) {
        const line = line0.trim();
        if (!line) continue;
        try {
          const obj = JSON.parse(line);
          if (obj?.type === "session_info" && typeof obj?.name === "string") {
            lastName = obj.name.trim();
          }
        } catch {
        }
      }
    }
    const tailLine = leftover.trim();
    if (tailLine) {
      try {
        const obj = JSON.parse(tailLine);
        if (obj?.type === "session_info" && typeof obj?.name === "string") {
          lastName = obj.name.trim();
        }
      } catch {
      }
    }
    return lastName;
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
    }
  }
}
function pickUpdatedAtFromTail(tail) {
  const lines = tail.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj?.type !== "message") continue;
      const ts = typeof obj?.timestamp === "string" ? obj.timestamp : null;
      if (!ts) continue;
      const d = new Date(ts);
      if (Number.isFinite(d.getTime())) return d.toISOString();
    } catch {
    }
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      const ts = typeof obj?.timestamp === "string" ? obj.timestamp : null;
      if (!ts) continue;
      const d = new Date(ts);
      if (Number.isFinite(d.getTime())) return d.toISOString();
    } catch {
    }
  }
  return null;
}
function pickFallbackTitleFromHead(path) {
  try {
    const raw = readFileSync5(path, { encoding: "utf8" });
    const lines = raw.split(/\r?\n/);
    for (const line0 of lines.slice(0, 2e3)) {
      const line = line0.trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line);
        if (obj?.type === "message" && obj?.message?.role === "user") {
          const content = obj?.message?.content;
          if (typeof content === "string") {
            const title = promptToSessionTitle([{ type: "text", text: content }]);
            if (title) return title;
          }
          if (Array.isArray(content)) {
            const title = promptToSessionTitle(
              content.filter(
                (block) => typeof block === "object" && block !== null && "type" in block && block.type === "text" && "text" in block && typeof block.text === "string"
              )
            );
            if (title) return title;
          }
        }
      } catch {
      }
    }
  } catch {
  }
  return null;
}
function readTitle(path, tail) {
  const name = pickTitleFromTail(tail) ?? scanSessionInfoNameFromFile(path);
  return name || pickFallbackTitleFromHead(path);
}
function readPiSessionTitle(path, tail) {
  try {
    return readTitle(path, tail ?? readTail(path));
  } catch {
    return null;
  }
}
function readSessionListItem(file, st, previous) {
  let header;
  try {
    const first = readFirstLine(file);
    header = first ? parseSessionHeader(first) : null;
  } catch {
    return void 0;
  }
  if (!header) return { item: null, complete: true };
  const item = {
    sessionId: header.sessionId,
    cwd: header.cwd,
    title: null,
    updatedAt: st.mtime.toISOString(),
    sessionFile: file
  };
  try {
    const tail = readTail(file);
    item.updatedAt = pickUpdatedAtFromTail(tail) ?? item.updatedAt;
    item.title = readTitle(file, tail);
    return { item, complete: true };
  } catch {
    return { item: { ...item, title: previous?.title ?? null }, complete: false };
  }
}
var listCache = /* @__PURE__ */ new Map();
function isUnchanged(cached, st) {
  return cached.ino === st.ino && cached.mtimeMs === st.mtimeMs && cached.ctimeMs === st.ctimeMs && cached.size === st.size;
}
function listPiSessions() {
  const sessionsDir = getPiSessionsDir();
  const files = [];
  walkJsonlFiles(sessionsDir, files);
  const nextCache = /* @__PURE__ */ new Map();
  const items = [];
  for (const file of files) {
    let st;
    try {
      st = statSync(file);
    } catch {
      continue;
    }
    const hit = listCache.get(file);
    if (hit && isUnchanged(hit, st)) {
      nextCache.set(file, hit);
      if (hit.item) items.push(hit.item);
      continue;
    }
    const read = readSessionListItem(file, st, hit?.item);
    if (!read) continue;
    if (read.complete) {
      nextCache.set(file, { ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, item: read.item });
    } else if (hit) {
      nextCache.set(file, hit);
    }
    if (read.item) items.push(read.item);
  }
  listCache = nextCache;
  items.sort((a, b) => {
    const aa = a.updatedAt ?? "";
    const bb = b.updatedAt ?? "";
    return bb.localeCompare(aa);
  });
  return items;
}
function findPiSession(sessionId) {
  const all = listPiSessions();
  return all.find((s) => s.sessionId === sessionId) ?? null;
}

// src/acp/translate/pi-messages.ts
function normalizePiMessageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c) => c?.type === "text" && typeof c.text === "string" ? c.text : "").filter(Boolean).join("");
}
function normalizePiAssistantText(content) {
  if (!Array.isArray(content)) return "";
  return content.map((c) => c?.type === "text" && typeof c.text === "string" ? c.text : "").filter(Boolean).join("");
}

// src/acp/pi-commands.ts
function piCommandPath(command) {
  const raw = typeof command.path === "string" ? command.path : command.sourceInfo?.path;
  if (typeof raw !== "string" || !raw.trim()) return null;
  return /^(builtin:|<)/.test(raw) ? null : raw;
}
var SKILL_COMMAND_PREFIX = "skill:";
function isSkillCommandName(name) {
  return name.startsWith(SKILL_COMMAND_PREFIX);
}
function toSkillCommandName(name) {
  return isSkillCommandName(name) ? `$${name.slice(SKILL_COMMAND_PREFIX.length)}` : name;
}
function parseSkillCommand(text) {
  const match = /^\/?\$([^\s]+)(?:\s+([\s\S]*))?$/u.exec(text.trim());
  if (!match) return null;
  const skill = match[1];
  if (!skill) return null;
  return { skill, rest: (match[2] ?? "").trim() };
}
function describeFallback(c) {
  const source = typeof c.source === "string" ? c.source : "";
  const location = typeof c.location === "string" ? c.location : "";
  const parts = [];
  if (source) parts.push(source);
  if (location) parts.push(location);
  return parts.length ? `(${parts.join(":")})` : "(command)";
}
function toAvailableCommandsFromPiGetCommands(data, opts) {
  const enableSkillCommands = opts?.enableSkillCommands ?? true;
  const includeExtensionCommands = opts?.includeExtensionCommands ?? false;
  const root = data;
  const commandsRaw = Array.isArray(root?.commands) ? root.commands : Array.isArray(root?.data?.commands) ? root.data.commands : [];
  const out = [];
  for (const c of commandsRaw) {
    const name = typeof c?.name === "string" ? c.name.trim() : "";
    if (!name) continue;
    const source = typeof c?.source === "string" ? c.source : "";
    if (!includeExtensionCommands && source === "extension") continue;
    if (!enableSkillCommands && isSkillCommandName(name)) continue;
    const desc = typeof c?.description === "string" ? c.description.trim() : "";
    out.push({
      name: toSkillCommandName(name),
      description: desc || describeFallback(c),
      // pi doesn't report which commands take arguments. Without an input, Zed sends the command
      // as soon as it is picked, leaving no chance to type any.
      input: { hint: "optional arguments" }
    });
  }
  return { commands: out, raw: commandsRaw };
}

// src/acp/agent.ts
import { isAbsolute as isAbsolute4 } from "path";
import { existsSync as existsSync4, readFileSync as readFileSync6, realpathSync, readdirSync as readdirSync3, statSync as statSync2, unlinkSync } from "fs";
import { join as join8, dirname as dirname2, basename, resolve as resolve4 } from "path";
import { homedir as homedir3 } from "os";
import { spawnSync } from "child_process";
import crossSpawn3 from "cross-spawn";

// src/acp/workspace-roots.ts
import { RequestError as RequestError4 } from "@agentclientprotocol/sdk/unstable";
import { isAbsolute as isAbsolute3, resolve as resolvePath2 } from "path";
function normalizeAdditionalDirectories(input, cwd) {
  if (!input || input.length === 0) return [];
  const resolvedCwd = resolvePath2(cwd);
  const out = [];
  for (const entry of input) {
    if (typeof entry !== "string") {
      throw RequestError4.invalidParams(`additionalDirectories entries must be absolute paths: ${String(entry)}`);
    }
    const dir = entry.trim();
    if (!dir) continue;
    if (!isAbsolute3(dir)) {
      throw RequestError4.invalidParams(`additionalDirectories entries must be absolute paths: ${entry}`);
    }
    if (resolvePath2(dir) === resolvedCwd) continue;
    if (!out.includes(dir)) out.push(dir);
  }
  return out;
}

// package.json
var package_default = {
  name: "pi-acp",
  version: "0.6.0",
  description: "ACP adapter for pi coding agent",
  license: "MIT",
  author: "Sergii Kozak <svkozak@gmail.com>",
  repository: {
    type: "git",
    url: "https://github.com/svkozak/pi-acp.git"
  },
  publishConfig: {
    access: "public"
  },
  bugs: {
    url: "https://github.com/svkozak/pi-acp/issues"
  },
  homepage: "https://github.com/svkozak/pi-acp#readme",
  keywords: [
    "acp",
    "agent-client-protocol",
    "pi-coding-agent",
    "adapter"
  ],
  engines: {
    node: ">=22"
  },
  type: "module",
  main: "dist/index.js",
  bin: {
    "pi-acp": "dist/index.js"
  },
  files: [
    "dist"
  ],
  scripts: {
    dev: "tsx src/index.ts",
    build: "tsup",
    "build:native": "node scripts/build-native.mjs",
    start: "node dist/index.js",
    format: "prettier . --write",
    typecheck: "tsc --noEmit",
    lint: "eslint .",
    test: "node --import tsx --test --test-concurrency=4 test/**/*.test.ts",
    smoke: "node scripts/smoke-acp.mjs",
    prepublishOnly: "npm run test && npm run build",
    prepare: "node scripts/prepare.mjs"
  },
  dependencies: {
    "@agentclientprotocol/sdk": "2.15.0",
    "cross-spawn": "^7.0.6",
    zod: "^3.25.0"
  },
  devDependencies: {
    "@eslint/js": "^9.17.0",
    "@types/cross-spawn": "^6.0.6",
    "@types/node": "^22.0.0",
    eslint: "^9.17.0",
    globals: "^15.14.0",
    prettier: "^3.8.3",
    tsup: "^8.0.0",
    tsx: "^4.0.0",
    typescript: "^5.6.0",
    "typescript-eslint": "^8.18.0"
  }
};

// src/package-info.ts
var packageInfo = {
  name: typeof package_default.name === "string" ? package_default.name : "pi-acp",
  version: typeof package_default.version === "string" ? package_default.version : "0.0.0"
};

// src/acp/agent.ts
var MODEL_CONFIG_ID = "model";
function commandText(message) {
  const trimmed = message.trimStart();
  return trimmed.startsWith("/") ? trimmed : message;
}
var PI_COMMANDS_TIMEOUT_MS = 5e3;
var BUILTIN_COMMAND_NAMES = /* @__PURE__ */ new Set([
  "compact",
  "autocompact",
  "export",
  "session",
  "status",
  "name",
  "steering",
  "follow-up",
  "changelog"
]);
var THOUGHT_LEVEL_CONFIG_ID = "thought_level";
function builtinAvailableCommands() {
  return [
    {
      name: "compact",
      description: "Manually compact the session context",
      input: { hint: "optional custom instructions" }
    },
    {
      name: "autocompact",
      description: "Toggle automatic context compaction",
      input: { hint: "on|off|toggle" }
    },
    {
      name: "export",
      description: "Export session to an HTML file in the session cwd"
    },
    {
      name: "session",
      description: "Show session stats (messages, tokens, cost, session file)"
    },
    {
      name: "status",
      description: "Show ACP adapter, protocol, model, thinking and context info"
    },
    {
      name: "name",
      description: "Set session display name",
      input: { hint: "<name>" }
    },
    {
      name: "steering",
      description: "Get/set pi steering message delivery mode (how queued steering messages are delivered)",
      input: { hint: "(no args to show) all | one-at-a-time" }
    },
    {
      name: "follow-up",
      description: "Get/set pi follow-up message delivery mode (how queued follow-up messages are delivered)",
      input: { hint: "(no args to show) all | one-at-a-time" }
    },
    {
      name: "changelog",
      description: "Show pi changelog"
    }
  ];
}
function formatTokenCount(value) {
  return value.toLocaleString("en-US");
}
async function buildAcpInfoText(opts) {
  const lines = [`Adapter: pi-acp ${opts.version}`, `ACP: v${opts.protocolVersion}`];
  let state = null;
  try {
    state = await opts.session.proc.getState();
  } catch {
  }
  const model = state?.model;
  if (typeof model?.provider === "string" && typeof model?.id === "string") {
    lines.push(`Model: ${model.provider}/${model.id}`);
  } else if (typeof model?.id === "string") {
    lines.push(`Model: ${model.id}`);
  } else {
    lines.push("Model: unknown");
  }
  lines.push(`Thinking: ${typeof state?.thinkingLevel === "string" ? state.thinkingLevel : "unknown"}`);
  lines.push("Permission: auto (pi runs tools without asking)");
  lines.push(`Plan tool: ${isPlanToolEnabled() ? "on" : "off"}`);
  lines.push("Subagents: off (not supported)");
  let used = null;
  let size = null;
  try {
    const stats = await opts.session.proc.getSessionStats();
    if (typeof stats?.contextUsage?.used === "number") used = stats.contextUsage.used;
    if (typeof stats?.contextUsage?.size === "number") size = stats.contextUsage.size;
  } catch {
  }
  if (used !== null && size !== null && size > 0) {
    const percent = Math.round(used / size * 100);
    lines.push(`Context: ${formatTokenCount(used)} / ${formatTokenCount(size)} tokens (${percent}%)`);
  } else {
    lines.push("Context: unknown");
  }
  lines.push(`Session: ${opts.session.sessionId}`);
  return lines.join("\n");
}
function mergeCommands(a, b) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const c of [...a, ...b]) {
    if (seen.has(c.name)) continue;
    seen.add(c.name);
    out.push(c);
  }
  return out;
}
var PiAcpAgent = class {
  conn;
  protocolVersion;
  sessions = new SessionManager();
  store = new SessionStore();
  // Sessions closed by this connection stay closed: prompting one must return
  // -32002 until the client explicitly loads/resumes it again.
  closedSessions = /* @__PURE__ */ new Set();
  restoringSessions = /* @__PURE__ */ new Map();
  dispose() {
    this.sessions.disposeAll();
  }
  // Remember recent session cwd and use it as the default filter.
  lastSessionCwd = null;
  constructor(conn, config) {
    this.protocolVersion = config?.protocolVersion ?? 1;
    this.conn = conn;
  }
  cleanupFailedNewSession(sessionId, state) {
    this.sessions.close(sessionId);
    const sessionFile = typeof state?.sessionFile === "string" && state.sessionFile.trim() ? state.sessionFile : this.store.get(sessionId)?.sessionFile;
    if (typeof sessionFile === "string" && sessionFile.trim()) {
      try {
        if (existsSync4(sessionFile)) unlinkSync(sessionFile);
      } catch {
      }
    }
    this.store.delete(sessionId);
  }
  findStoredSession(sessionId) {
    const stored = this.store.get(sessionId);
    if (stored?.cwd && stored?.sessionFile) {
      return { cwd: stored.cwd, sessionFile: stored.sessionFile };
    }
    const piSession = findPiSession(sessionId);
    if (!piSession) return null;
    this.store.upsert({
      sessionId,
      cwd: piSession.cwd,
      sessionFile: piSession.sessionFile
    });
    return {
      cwd: piSession.cwd,
      sessionFile: piSession.sessionFile
    };
  }
  /** pi writes a session's file with its first reply; until then a new pi process can't resume it. */
  canRestart(sessionId) {
    const stored = this.findStoredSession(sessionId);
    return stored !== null && existsSync4(stored.sessionFile);
  }
  async restoreSession(sessionId, opts) {
    if (this.closedSessions.has(sessionId)) {
      throw RequestError5.sessionNotFound(sessionId);
    }
    const existing = this.sessions.maybeGet(sessionId);
    if (existing && !(existing.isClosed && this.canRestart(sessionId))) return existing;
    if (existing) {
      this.sessions.close(sessionId);
      opts ??= { cwd: existing.cwd, mcpServers: existing.mcpServers };
    }
    const inFlight = this.restoringSessions.get(sessionId);
    if (inFlight) return inFlight;
    const restorePromise = (async () => {
      const stored = this.findStoredSession(sessionId);
      if (!stored) {
        throw RequestError5.sessionNotFound(sessionId);
      }
      const cwd = opts?.cwd ?? stored.cwd;
      let proc;
      const mcpBridge = createMcpBridge(planPiMcpServers(opts?.mcpServers).servers);
      const planBridge = createPlanBridge();
      try {
        proc = await PiRpcProcess.spawn({
          cwd,
          sessionPath: stored.sessionFile,
          piCommand: process.env.PI_ACP_PI_COMMAND,
          additionalDirectories: opts?.additionalDirectories,
          ...buildExtensionSpawnParams(mcpBridge, planBridge)
        });
      } catch (e) {
        disposeMcpBridge(mcpBridge);
        disposePlanBridge(planBridge);
        if (e?.name === "PiRpcSpawnError") {
          throw RequestError5.internalError({ code: e?.code }, String(e?.message ?? e));
        }
        throw e;
      }
      const fileCommands = loadSlashCommands(cwd);
      const session = this.sessions.getOrCreate(sessionId, {
        cwd,
        mcpServers: opts?.mcpServers ?? [],
        conn: this.conn,
        proc,
        fileCommands,
        additionalDirectories: opts?.additionalDirectories,
        protocolVersion: this.protocolVersion
      });
      this.lastSessionCwd = cwd;
      this.store.upsert({ sessionId, cwd, sessionFile: stored.sessionFile });
      const title = readPiSessionTitle(stored.sessionFile);
      if (title) await session.restoreTitle(title);
      return session;
    })();
    this.restoringSessions.set(sessionId, restorePromise);
    try {
      return await restorePromise;
    } finally {
      this.restoringSessions.delete(sessionId);
    }
  }
  async initialize(params) {
    const supportedVersion = 1;
    const requested = params.protocolVersion;
    return {
      protocolVersion: requested === supportedVersion ? requested : supportedVersion,
      agentInfo: {
        name: packageInfo.name,
        title: "pi ACP adapter",
        version: packageInfo.version
      },
      // Zed uses ClientCapabilities._meta["terminal-auth"] for its "Authenticate"
      // banner; `type: "terminal"` is only advertised to clients that can launch it.
      authMethods: getAuthMethods({
        supportsTerminalAuthMeta: params?.clientCapabilities?._meta?.["terminal-auth"] === true,
        clientSupportsTerminalAuth: params?.clientCapabilities?.auth?.terminal === true
      }),
      // Advertises the `_session/steering` extension: clients may inject a message into the
      // running turn instead of queueing a whole prompt behind it.
      _meta: { steering: { supported: true } },
      agentCapabilities: {
        loadSession: true,
        mcpCapabilities: { http: true, sse: false },
        promptCapabilities: {
          image: true,
          audio: false,
          // Resource blocks are converted to prompt text, so this is safe to
          // advertise; set PI_ACP_ENABLE_EMBEDDED_CONTEXT=false to opt out.
          embeddedContext: process.env.PI_ACP_ENABLE_EMBEDDED_CONTEXT !== "false"
        },
        sessionCapabilities: {
          // **UNSTABLE** ACP capability used by Zed's codex-acp adapter.
          // Enables a native session picker in clients that support it.
          list: {},
          delete: {},
          additionalDirectories: {},
          // Whole-session fork (pi `clone`); cursor-based forks are rejected.
          fork: {},
          resume: {},
          close: {}
        }
      }
    };
  }
  async newSession(params) {
    if (!isAbsolute4(params.cwd)) {
      throw RequestError5.invalidParams(`cwd must be an absolute path: ${params.cwd}`);
    }
    const additionalDirectories = normalizeAdditionalDirectories(params.additionalDirectories, params.cwd);
    this.lastSessionCwd = params.cwd;
    const fileCommands = loadSlashCommands(params.cwd);
    const enableSkillCommands = getEnableSkillCommands(params.cwd);
    const mcpPlan = planPiMcpServers(params.mcpServers);
    const mcpBridge = createMcpBridge(mcpPlan.servers);
    const planBridge = createPlanBridge();
    let session;
    try {
      session = await this.sessions.create({
        cwd: params.cwd,
        mcpServers: params.mcpServers,
        conn: this.conn,
        fileCommands,
        piCommand: process.env.PI_ACP_PI_COMMAND,
        additionalDirectories,
        mcpBridge,
        planBridge,
        protocolVersion: this.protocolVersion
      });
    } catch (err) {
      disposeMcpBridge(mcpBridge);
      disposePlanBridge(planBridge);
      throw err;
    }
    let state = null;
    let availableModels = null;
    let stateErr = null;
    let availableModelsErr = null;
    const piCommandsPromise = typeof session.proc.getCommands === "function" ? session.proc.getCommands(PI_COMMANDS_TIMEOUT_MS).catch(() => null) : Promise.resolve(null);
    await Promise.all([
      piCommandsPromise,
      session.proc.getState().then((s) => {
        state = s;
      }).catch((err) => {
        stateErr = err;
        state = null;
      }),
      session.proc.getAvailableModels().then((m) => {
        availableModels = m;
      }).catch((err) => {
        availableModelsErr = err;
        availableModels = null;
      })
    ]);
    const availableModelsAuthErr = maybeAuthRequiredError(availableModelsErr);
    if (availableModelsAuthErr) {
      this.cleanupFailedNewSession(session.sessionId, state);
      throw availableModelsAuthErr;
    }
    if (availableModelsErr) {
      this.cleanupFailedNewSession(session.sessionId, state);
      throw RequestError5.internalError({}, String(availableModelsErr?.message ?? availableModelsErr));
    }
    const rawModelsCount = Array.isArray(availableModels?.models) ? availableModels.models.length : 0;
    if (rawModelsCount === 0) {
      this.cleanupFailedNewSession(session.sessionId, state);
      throw RequestError5.authRequired(
        { authMethods: getAuthMethods() },
        "Configure an API key or log in with an OAuth provider."
      );
    }
    if (stateErr && maybeAuthRequiredError(stateErr)) {
      this.cleanupFailedNewSession(session.sessionId, state);
      throw RequestError5.authRequired(
        { authMethods: getAuthMethods() },
        "Configure an API key or log in with an OAuth provider."
      );
    }
    let configuration;
    try {
      if (stateErr) throw stateErr;
      configuration = await getSessionConfiguration(session.proc, { state, availableModels });
    } catch (err) {
      this.cleanupFailedNewSession(session.sessionId, state);
      throw maybeAuthRequiredError(err) ?? RequestError5.internalError({}, String(err?.message ?? err));
    }
    const { configOptions, modes } = configuration;
    const startupInfoMode = getStartupInfoMode(params.cwd);
    const checkForUpdates = isUpdateCheckEnabled();
    const piVersion = startupInfoMode === "off" || !checkForUpdates ? null : getInstalledPiVersion();
    const updateNotice = checkForUpdates && piVersion ? buildUpdateNotice(piVersion) : null;
    const piCommands = await piCommandsPromise;
    const preludeText = this.protocolVersion === 2 || startupInfoMode === "off" ? "" : startupInfoMode === "notice" ? updateNotice ? updateNotice + "\n" : "" : buildStartupInfo({
      cwd: params.cwd,
      fileCommands,
      piCommands,
      piVersion,
      updateNotice,
      additionalDirectories
    });
    if (preludeText) session.setStartupInfo(preludeText);
    if (this.protocolVersion === 1) this.sessions.closeAllExcept?.(session.sessionId);
    const response = {
      sessionId: session.sessionId,
      configOptions,
      modes,
      _meta: {
        piAcp: {
          startupInfo: preludeText || null,
          ...mcpPlan.servers.length || mcpPlan.skipped.length ? {
            mcp: {
              registered: mcpPlan.servers.map((server) => server.name),
              skipped: mcpPlan.skipped
            }
          } : {}
        }
      }
    };
    if (preludeText) setTimeout(() => session.sendStartupInfoIfPending(), 0);
    this.publishAvailableCommands(session, params.cwd, enableSkillCommands, piCommands ?? void 0);
    return response;
  }
  async authenticate(_params) {
    return;
  }
  /** True when a prompt is handled by the adapter itself (no pi turn, no model call). */
  isBuiltinCommand(message) {
    const trimmed = message.trimStart();
    if (!trimmed.startsWith("/")) return false;
    const text = trimmed.trim();
    const space = text.indexOf(" ");
    const cmd = space === -1 ? text.slice(1) : text.slice(1, space);
    return BUILTIN_COMMAND_NAMES.has(cmd);
  }
  async extMethod(method, params) {
    if (method === "_session/steering") {
      return this.steering(params);
    }
    throw RequestError5.methodNotFound(method);
  }
  /**
   * `_session/steering`: inject a message into the running turn. When nothing is running the
   * host can either ask for a normal prompt (`promptRequired`) or let it start a new turn.
   */
  async steering(params) {
    const sessionId = params.sessionId;
    if (typeof sessionId !== "string" || !Array.isArray(params.prompt)) {
      throw RequestError5.invalidParams("sessionId and prompt are required");
    }
    const prompt = params.prompt;
    const session = await this.restoreSession(sessionId);
    if (session.isRunning) {
      const { message, images } = promptToPiMessage(prompt);
      try {
        await session.steer(commandText(message), images);
        return { outcome: "injected" };
      } catch {
        return { outcome: "failed" };
      }
    }
    const meta = params._meta;
    if (meta?.steering?.idleBehavior === "promptRequired") {
      return { outcome: "promptRequired", reason: "noRunningTurn" };
    }
    if (session.isClosed) return { outcome: "failed" };
    void this.runPrompt({ sessionId, prompt }).catch(
      (error) => this.conn.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Error: ${toPromptError(error).message}` }
        }
      }).catch(() => {
      })
    );
    return { outcome: "startedNewTurn", detached: true };
  }
  async prompt(params) {
    try {
      return await this.runPrompt(params);
    } catch (error) {
      throw toPromptError(error);
    }
  }
  async runPrompt(params) {
    const session = await this.restoreSession(params.sessionId);
    const piMessage = promptToPiMessage(params.prompt);
    const images = piMessage.images;
    let message = commandText(piMessage.message);
    if (images.length === 0) {
      const skill = parseSkillCommand(message);
      if (skill) {
        try {
          const piCommands = await session.proc.getCommands(PI_COMMANDS_TIMEOUT_MS);
          const { raw } = toAvailableCommandsFromPiGetCommands(piCommands, {
            enableSkillCommands: true,
            includeExtensionCommands: true
          });
          const target = `${SKILL_COMMAND_PREFIX}${skill.skill}`;
          if (raw.some((command) => command.name === target)) {
            message = skill.rest ? `/${target} ${skill.rest}` : `/${target}`;
          }
        } catch {
        }
      }
    }
    if (images.length === 0 && message.trimStart().startsWith("/")) {
      const trimmed = message.trim();
      const space = trimmed.indexOf(" ");
      const cmd = space === -1 ? trimmed.slice(1) : trimmed.slice(1, space);
      const argsString = space === -1 ? "" : trimmed.slice(space + 1);
      const args = parseCommandArgs(argsString);
      if (cmd === "compact") {
        const customInstructions = args.join(" ").trim() || void 0;
        const res = await session.proc.compact(customInstructions);
        const r = res && typeof res === "object" ? res : null;
        const tokensBefore = typeof r?.tokensBefore === "number" ? r.tokensBefore : null;
        const summary = typeof r?.summary === "string" ? r.summary : null;
        const headerLines = [
          `Compaction completed.${customInstructions ? " (custom instructions applied)" : ""}`,
          tokensBefore !== null ? `Tokens before: ${tokensBefore}` : null
        ].filter(Boolean);
        const text = headerLines.join("\n") + (summary ? `

${summary}` : "");
        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text }
          }
        });
        await session.publishContextUsage();
        return { stopReason: "end_turn" };
      }
      if (cmd === "session") {
        const stats = await session.proc.getSessionStats();
        const lines = [];
        if (stats?.sessionId) lines.push(`Session: ${stats.sessionId}`);
        if (stats?.sessionFile) lines.push(`Session file: ${stats.sessionFile}`);
        if (typeof stats?.totalMessages === "number") lines.push(`Messages: ${stats.totalMessages}`);
        if (typeof stats?.cost === "number") lines.push(`Cost: ${stats.cost}`);
        const t = stats?.tokens;
        if (t && typeof t === "object") {
          const parts = [];
          if (typeof t.input === "number") parts.push(`in ${t.input}`);
          if (typeof t.output === "number") parts.push(`out ${t.output}`);
          if (typeof t.cacheRead === "number") parts.push(`cache read ${t.cacheRead}`);
          if (typeof t.cacheWrite === "number") parts.push(`cache write ${t.cacheWrite}`);
          if (typeof t.total === "number") parts.push(`total ${t.total}`);
          if (parts.length) lines.push(`Tokens: ${parts.join(", ")}`);
        }
        const text = lines.length ? lines.join("\n") : `Session stats:
${JSON.stringify(stats, null, 2)}`;
        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text }
          }
        });
        return { stopReason: "end_turn" };
      }
      if (cmd === "status") {
        const text = await buildAcpInfoText({
          version: packageInfo.version,
          protocolVersion: this.protocolVersion,
          session
        });
        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text }
          }
        });
        return { stopReason: "end_turn" };
      }
      if (cmd === "name") {
        const name = args.join(" ").trim();
        if (!name) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Usage: /name <name>" }
            }
          });
          return { stopReason: "end_turn" };
        }
        try {
          await session.setSessionName(name);
        } catch (e) {
          const msg = String(e?.message ?? e);
          const hint = /set_session_name/i.test(msg) ? " This requires a newer pi version that supports `set_session_name` in RPC mode." : "";
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `Failed to set session name: ${msg}${hint}` }
            }
          });
          return { stopReason: "end_turn" };
        }
        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `Session name set: ${name}` }
          }
        });
        return { stopReason: "end_turn" };
      }
      if (cmd === "steering") {
        const modeRaw = String(args[0] ?? "").toLowerCase();
        const state = await session.proc.getState();
        const current = String(state?.steeringMode ?? "");
        if (!modeRaw) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: `Steering mode: ${current || "unknown"}`
              }
            }
          });
          return { stopReason: "end_turn" };
        }
        if (modeRaw !== "all" && modeRaw !== "one-at-a-time") {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: "Usage: /steering all | /steering one-at-a-time"
              }
            }
          });
          return { stopReason: "end_turn" };
        }
        await session.proc.setSteeringMode(modeRaw);
        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `Steering mode set to: ${modeRaw}` }
          }
        });
        return { stopReason: "end_turn" };
      }
      if (cmd === "follow-up") {
        const modeRaw = String(args[0] ?? "").toLowerCase();
        const state = await session.proc.getState();
        const current = String(state?.followUpMode ?? "");
        if (!modeRaw) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: `Follow-up mode: ${current || "unknown"}`
              }
            }
          });
          return { stopReason: "end_turn" };
        }
        if (modeRaw !== "all" && modeRaw !== "one-at-a-time") {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: "Usage: /follow-up all | /follow-up one-at-a-time"
              }
            }
          });
          return { stopReason: "end_turn" };
        }
        await session.proc.setFollowUpMode(modeRaw);
        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `Follow-up mode set to: ${modeRaw}` }
          }
        });
        return { stopReason: "end_turn" };
      }
      if (cmd === "changelog") {
        const findChangelog = () => {
          try {
            const whichCmd = process.platform === "win32" ? "where" : "which";
            const which = spawnSync(whichCmd, ["pi"], { encoding: "utf-8" });
            const piPath = String(which.stdout ?? "").split(/\r?\n/)[0]?.trim();
            if (piPath) {
              const resolved = realpathSync(piPath);
              const pkgRoot = dirname2(dirname2(resolved));
              const p = join8(pkgRoot, "CHANGELOG.md");
              if (existsSync4(p)) return p;
            }
          } catch {
          }
          try {
            const npmRoot = spawnSync("npm", ["root", "-g"], { encoding: "utf-8" });
            const root = String(npmRoot.stdout ?? "").trim();
            if (root) {
              const p = join8(root, "@earendil-works", "pi-coding-agent", "CHANGELOG.md");
              if (existsSync4(p)) return p;
            }
          } catch {
          }
          return null;
        };
        const changelogPath = findChangelog();
        if (!changelogPath) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Changelog not found (couldn't locate pi installation)." }
            }
          });
          return { stopReason: "end_turn" };
        }
        let text = "";
        try {
          text = readFileSync6(changelogPath, "utf-8");
        } catch (e) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `Failed to read changelog: ${String(e?.message ?? e)}` }
            }
          });
          return { stopReason: "end_turn" };
        }
        const maxChars = 2e4;
        if (text.length > maxChars) text = text.slice(0, maxChars) + "\n\n...(truncated)...";
        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text }
          }
        });
        return { stopReason: "end_turn" };
      }
      if (cmd === "export") {
        const state = await session.proc.getState();
        const sessionFile = typeof state?.sessionFile === "string" ? state.sessionFile : null;
        const messageCount = typeof state?.messageCount === "number" ? state.messageCount : 0;
        if (!sessionFile || messageCount === 0 || !existsSync4(sessionFile)) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: "Nothing to export yet (no session messages). Send a prompt first."
              }
            }
          });
          return { stopReason: "end_turn" };
        }
        try {
          const raw = readFileSync6(sessionFile, "utf-8");
          if (raw.trim().length === 0) {
            await this.conn.sessionUpdate({
              sessionId: session.sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: {
                  type: "text",
                  text: "Nothing to export yet (empty session file). Send a prompt first."
                }
              }
            });
            return { stopReason: "end_turn" };
          }
        } catch {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: "Couldn't read session file for export. Try sending a prompt first."
              }
            }
          });
          return { stopReason: "end_turn" };
        }
        const safeSessionId = session.sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
        const outputPath = join8(session.cwd, `pi-session-${safeSessionId}.html`);
        let resultPath = "";
        try {
          const result2 = await session.proc.exportHtml(outputPath);
          resultPath = result2.path;
        } catch (e) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: `Export failed: ${String(e?.message ?? e)}`
              }
            }
          });
          return { stopReason: "end_turn" };
        }
        if (!resultPath) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: "Export failed: no output path returned by pi."
              }
            }
          });
          return { stopReason: "end_turn" };
        }
        const uri = `file://${resultPath}`;
        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "Session exported: "
            }
          }
        });
        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "resource_link",
              name: `pi-session-${safeSessionId}.html`,
              uri,
              mimeType: "text/html",
              title: "Session exported"
            }
          }
        });
        return { stopReason: "end_turn" };
      }
      if (cmd === "autocompact") {
        const mode = (args[0] ?? "toggle").toLowerCase();
        let enabled = null;
        if (mode === "on" || mode === "true" || mode === "enable" || mode === "enabled") enabled = true;
        else if (mode === "off" || mode === "false" || mode === "disable" || mode === "disabled") enabled = false;
        if (enabled === null) {
          const state = await session.proc.getState();
          const current = Boolean(state?.autoCompactionEnabled);
          enabled = !current;
        }
        await session.proc.setAutoCompaction(enabled);
        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `Auto-compaction ${enabled ? "enabled" : "disabled"}.`
            }
          }
        });
        return { stopReason: "end_turn" };
      }
    }
    if (images.length === 0 && message.trimStart().startsWith("/")) {
      const trimmed = message.trim();
      const space = trimmed.indexOf(" ");
      const commandName = space === -1 ? trimmed.slice(1) : trimmed.slice(1, space);
      try {
        const piCommands = await session.proc.getCommands(PI_COMMANDS_TIMEOUT_MS);
        const { raw } = toAvailableCommandsFromPiGetCommands(piCommands, {
          enableSkillCommands: true,
          includeExtensionCommands: true
        });
        const isExtensionCommand = raw.some((command) => command.source === "extension" && command.name === commandName);
        if (isExtensionCommand) {
          const result2 = await session.runExtensionCommand(message);
          return { stopReason: result2 === "cancelled" ? "cancelled" : "end_turn" };
        }
      } catch {
      }
    }
    const result = await session.prompt(message, images, promptToSessionTitle(params.prompt) ?? void 0);
    return { stopReason: result };
  }
  async cancel(params) {
    const session = this.sessions.maybeGet(params.sessionId);
    if (!session || session.isClosed) return;
    await session.cancel();
  }
  async listSessions(params) {
    if (typeof params.cwd === "string" && !isAbsolute4(params.cwd)) {
      throw RequestError5.invalidParams(`cwd must be an absolute path: ${params.cwd}`);
    }
    const all = listPiSessions();
    const effectiveCwd = params.cwd ?? this.lastSessionCwd;
    const filtered = effectiveCwd ? all.filter((s) => s.cwd === effectiveCwd) : all;
    let start = 0;
    if (params.cursor !== void 0 && params.cursor !== null) {
      if (!/^[0-9]+$/u.test(params.cursor)) {
        throw RequestError5.invalidParams(`Unknown cursor: ${params.cursor}`);
      }
      start = Number.parseInt(params.cursor, 10);
    }
    const PAGE_SIZE = 50;
    const page = filtered.slice(start, start + PAGE_SIZE);
    const sessions = page.map((s) => ({
      sessionId: s.sessionId,
      cwd: s.cwd,
      title: s.title,
      updatedAt: s.updatedAt
    }));
    const nextCursor = start + PAGE_SIZE < filtered.length ? String(start + PAGE_SIZE) : null;
    return { sessions, nextCursor, _meta: {} };
  }
  async loadSession(params) {
    if (!isAbsolute4(params.cwd)) {
      throw RequestError5.invalidParams(`cwd must be an absolute path: ${params.cwd}`);
    }
    this.sessions.close(params.sessionId);
    this.lastSessionCwd = params.cwd;
    const stored = this.findStoredSession(params.sessionId);
    if (!stored) {
      throw RequestError5.sessionNotFound(params.sessionId);
    }
    const enableSkillCommands = getEnableSkillCommands(params.cwd);
    const additionalDirectories = normalizeAdditionalDirectories(params.additionalDirectories, params.cwd);
    this.closedSessions.delete(params.sessionId);
    const session = await this.restoreSession(params.sessionId, {
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      additionalDirectories
    });
    const proc = session.proc;
    let configuration;
    try {
      configuration = await getSessionConfiguration(proc);
    } catch (err) {
      this.sessions.close(session.sessionId);
      throw err;
    }
    const { configOptions, modes } = configuration;
    if (this.protocolVersion === 1) this.sessions.closeAllExcept?.(session.sessionId);
    this.store.upsert({
      sessionId: params.sessionId,
      cwd: params.cwd,
      sessionFile: stored.sessionFile
    });
    const data = await proc.getMessages();
    const messages = Array.isArray(data?.messages) ? data.messages : [];
    const toolInputs = /* @__PURE__ */ new Map();
    for (const m of messages) {
      const role = String(m?.role ?? "");
      if (role === "user") {
        const text = normalizePiMessageText(m?.content);
        if (text) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text }
            }
          });
        }
      }
      if (role === "assistant") {
        for (const block of Array.isArray(m?.content) ? m.content : []) {
          if (block?.type === "toolCall" && typeof block.id === "string") {
            toolInputs.set(block.id, block.arguments);
          }
        }
        const text = normalizePiAssistantText(m?.content);
        if (text) {
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text }
            }
          });
        }
      }
      if (role === "toolResult") {
        const toolName = String(m?.toolName ?? "tool");
        const toolCallId = String(m?.toolCallId ?? crypto.randomUUID());
        const toolInput = toolInputs.get(toolCallId);
        const isError = Boolean(m?.isError);
        const isBash = isBashTool(toolName);
        if (isBash) {
          const text2 = bashResultText(m);
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId,
              title: bashCommand(toolInput) ?? bashCommand(m) ?? toolName,
              kind: "execute",
              status: isError ? "failed" : "completed",
              rawInput: toolInput ?? null,
              content: bashTerminalContent(toolCallId),
              _meta: bashTerminalInfoMeta(toolCallId, params.cwd)
            }
          });
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: isError ? "failed" : "completed",
              _meta: {
                ...text2 ? bashTerminalOutputMeta(toolCallId, text2) : {},
                ...bashTerminalExitMeta(toolCallId, bashExitCode(m, isError))
              }
            }
          });
          continue;
        }
        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId,
            title: toolName,
            kind: toToolKind(toolName),
            status: isError ? "failed" : "completed",
            locations: toToolCallLocations(toolName, toolInput, params.cwd),
            rawInput: toolInput ?? null,
            rawOutput: m
          }
        });
        const text = toolResultToText(m);
        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: isError ? "failed" : "completed",
            content: text ? [{ type: "content", content: { type: "text", text } }] : null,
            rawOutput: m
          }
        });
      }
    }
    const response = {
      configOptions,
      modes,
      _meta: {
        piAcp: {
          startupInfo: null
        }
      }
    };
    this.publishAvailableCommands(session, params.cwd, enableSkillCommands);
    return response;
  }
  async deleteSession(params) {
    await this.restoringSessions.get(params.sessionId)?.catch(() => {
    });
    const live = this.sessions.maybeGet(params.sessionId);
    if (live) await live.cancelForClose().catch(() => {
    });
    this.sessions.close(params.sessionId);
    const stored = this.store.get(params.sessionId);
    const piSession = findPiSession(params.sessionId);
    if (!stored && !piSession) {
      return {};
    }
    const sessionFile = stored?.sessionFile ?? piSession?.sessionFile;
    if (sessionFile) {
      try {
        if (existsSync4(sessionFile)) unlinkSync(sessionFile);
      } catch {
      }
    }
    this.store.delete(params.sessionId);
    return {};
  }
  async resumeSession(params) {
    if (!isAbsolute4(params.cwd)) {
      throw RequestError5.invalidParams(`cwd must be an absolute path: ${params.cwd}`);
    }
    this.sessions.close(params.sessionId);
    this.lastSessionCwd = params.cwd;
    const stored = this.findStoredSession(params.sessionId);
    if (!stored) {
      throw RequestError5.sessionNotFound(params.sessionId);
    }
    const additionalDirectories = normalizeAdditionalDirectories(params.additionalDirectories, params.cwd);
    this.closedSessions.delete(params.sessionId);
    const session = await this.restoreSession(params.sessionId, {
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      additionalDirectories
    });
    let configuration;
    try {
      configuration = await getSessionConfiguration(session.proc);
    } catch (err) {
      this.sessions.close(session.sessionId);
      throw err;
    }
    const { configOptions, modes } = configuration;
    this.store.upsert({ sessionId: params.sessionId, cwd: params.cwd, sessionFile: stored.sessionFile });
    if (this.protocolVersion === 1) this.sessions.closeAllExcept?.(session.sessionId);
    this.publishAvailableCommands(session, params.cwd, getEnableSkillCommands(params.cwd));
    return { configOptions, modes };
  }
  async forkSession(params) {
    if (params.cursorId) {
      throw RequestError5.invalidParams("Forking at a cursor is not supported by pi-acp");
    }
    const stored = this.findStoredSession(params.sessionId);
    if (!stored) {
      throw RequestError5.sessionNotFound(params.sessionId);
    }
    const cwd = params.cwd || stored.cwd;
    const additionalDirectories = normalizeAdditionalDirectories(params.additionalDirectories, cwd);
    const scratch = await PiRpcProcess.spawn({
      cwd,
      sessionPath: stored.sessionFile,
      piCommand: process.env.PI_ACP_PI_COMMAND
    });
    let state;
    try {
      await scratch.clone();
      state = await scratch.getState();
    } finally {
      try {
        scratch.dispose();
      } catch {
      }
    }
    const sessionId = typeof state?.sessionId === "string" ? state.sessionId : null;
    const sessionFile = typeof state?.sessionFile === "string" ? state.sessionFile : null;
    if (!sessionId || !sessionFile) {
      throw RequestError5.internalError({}, "pi clone did not return a new session");
    }
    this.store.upsert({ sessionId, cwd, sessionFile });
    const session = await this.restoreSession(sessionId, {
      cwd,
      mcpServers: params.mcpServers,
      additionalDirectories
    });
    let configuration;
    try {
      configuration = await getSessionConfiguration(session.proc);
    } catch (err) {
      this.sessions.close(session.sessionId);
      throw err;
    }
    const { configOptions, modes } = configuration;
    if (this.protocolVersion === 1) this.sessions.closeAllExcept?.(session.sessionId);
    this.publishAvailableCommands(session, cwd, getEnableSkillCommands(cwd));
    return { sessionId, configOptions, modes };
  }
  async closeSession(params) {
    const live = this.sessions.maybeGet?.(params.sessionId);
    if (live) await live.cancelForClose();
    this.sessions.close(params.sessionId);
    this.closedSessions.add(params.sessionId);
    return {};
  }
  async logout(_params) {
    return {};
  }
  publishAvailableCommands(session, cwd, enableSkillCommands, preFetched) {
    const isActive = () => this.sessions.maybeGet(session.sessionId) === session;
    setTimeout(() => {
      void (async () => {
        if (!isActive()) return;
        await session.publishContextUsage();
        if (!isActive()) return;
        try {
          const pi = preFetched ?? await session.proc.getCommands(PI_COMMANDS_TIMEOUT_MS);
          if (!isActive()) return;
          const { commands } = toAvailableCommandsFromPiGetCommands(pi, {
            enableSkillCommands,
            includeExtensionCommands: true
          });
          await this.conn.sessionUpdate({
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "available_commands_update",
              availableCommands: mergeCommands(commands, builtinAvailableCommands())
            }
          }).catch(() => {
          });
          return;
        } catch {
        }
        if (!isActive()) return;
        await this.conn.sessionUpdate({
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: mergeCommands(toAvailableCommands(loadSlashCommands(cwd)), builtinAvailableCommands())
          }
        }).catch(() => {
        });
      })();
    }, 0);
  }
  /** Kept for callers that switch models directly; ACP exposes this via `session/set_config_option`. */
  /** Id of the last assistant message emitted for a session (ACP v2). */
  lastMessageId(sessionId) {
    return this.sessions.maybeGet(sessionId)?.lastMessageId ?? null;
  }
  async unstable_setSessionModel(params) {
    const session = await this.restoreSession(params.sessionId);
    await setSessionModel(session.proc, params.modelId);
    await emitConfigOptionsUpdate(this.conn, session.sessionId, session.proc);
    await session.publishContextUsage();
  }
  async setSessionMode(params) {
    const session = await this.restoreSession(params.sessionId);
    const mode = params.modeId;
    if (typeof mode !== "string" || mode.length === 0) {
      throw RequestError5.invalidParams("Expected nonempty string modeId");
    }
    const availableModes = await session.proc.getAvailableThinkingLevels();
    if (availableModes.length > 0 && !availableModes.includes(mode)) {
      throw RequestError5.invalidParams(`Unknown modeId: ${mode}`);
    }
    await session.proc.setThinkingLevel(mode);
    await emitConfigOptionsUpdate(this.conn, session.sessionId, session.proc);
    return {};
  }
  async setSessionConfigOption(params) {
    const session = await this.restoreSession(params.sessionId);
    const configId = String(params.configId);
    let modelChanged = false;
    if (typeof params.value !== "string") {
      throw RequestError5.invalidParams(`Expected string value for config option: ${configId}`);
    }
    if (configId === MODEL_CONFIG_ID) {
      await setSessionModel(session.proc, params.value);
      modelChanged = true;
    } else if (configId === THOUGHT_LEVEL_CONFIG_ID) {
      if (params.value.length === 0) {
        throw RequestError5.invalidParams("Expected nonempty thinking level");
      }
      await session.proc.setThinkingLevel(params.value);
    } else {
      throw RequestError5.invalidParams(`Unknown config option: ${configId}`);
    }
    const configOptions = await emitConfigOptionsUpdate(this.conn, session.sessionId, session.proc);
    if (modelChanged) await session.publishContextUsage();
    return { configOptions };
  }
};
async function getThinkingState(proc, pre) {
  const state = pre?.state ?? await proc.getState();
  const available = await proc.getAvailableThinkingLevels();
  const current = state && typeof state === "object" && "thinkingLevel" in state ? state.thinkingLevel : void 0;
  if (typeof current !== "string" || current.length === 0 || !available.includes(current)) {
    throw new Error("pi returned a thinking level absent from available levels");
  }
  return {
    currentModeId: current,
    availableModes: available.map((id) => ({
      id,
      name: `Thinking: ${id}`,
      description: null
    }))
  };
}
async function getSessionConfiguration(proc, pre) {
  const state = pre?.state ?? await proc.getState();
  const [models, modes] = await Promise.all([getModelState(proc, { ...pre, state }), getThinkingState(proc, { state })]);
  return {
    configOptions: buildConfigOptions({ models, modes }),
    models,
    modes
  };
}
function buildConfigOptions(state) {
  const configOptions = [
    {
      type: "select",
      id: THOUGHT_LEVEL_CONFIG_ID,
      category: "thought_level",
      name: "Thinking",
      description: "Set the reasoning effort for this session",
      currentValue: state.modes.currentModeId,
      options: state.modes.availableModes.map((mode) => ({
        value: mode.id,
        name: mode.name,
        description: mode.description ?? null
      }))
    }
  ];
  if (state.models?.availableModels.length) {
    configOptions.unshift({
      type: "select",
      id: MODEL_CONFIG_ID,
      category: "model",
      name: "Model",
      description: "Select the model for this session",
      currentValue: state.models.currentModelId,
      options: groupModelsByProvider(state.models.availableModels)
    });
  }
  return configOptions;
}
function groupModelsByProvider(models) {
  const groups = /* @__PURE__ */ new Map();
  for (const model of models) {
    let options = groups.get(model.provider);
    if (!options) {
      options = [];
      groups.set(model.provider, options);
    }
    if (options.some((option) => option.value === model.modelId)) continue;
    options.push({ value: model.modelId, name: model.name, description: model.description ?? null });
  }
  if (groups.size <= 1) return [...groups.values()].flat();
  return [...groups].map(([provider, options]) => ({ group: provider, name: provider, options }));
}
async function getModelState(proc, pre) {
  let availableModels = [];
  const data = pre?.availableModels ?? await (async () => {
    try {
      return await proc.getAvailableModels();
    } catch {
      return null;
    }
  })();
  const models = Array.isArray(data?.models) ? data.models : [];
  availableModels = models.map((m) => {
    const provider = String(m?.provider ?? "").trim();
    const id = String(m?.id ?? "").trim();
    if (!provider || !id) return null;
    return advertisedModel(provider, id, m?.name);
  }).filter(Boolean);
  let currentModelId = null;
  const state = pre?.state ?? await (async () => {
    try {
      return await proc.getState();
    } catch {
      return null;
    }
  })();
  const model = state?.model;
  if (model && typeof model === "object") {
    const provider = String(model.provider ?? "").trim();
    const id = String(model.id ?? "").trim();
    if (provider && id) {
      currentModelId = `${provider}/${id}`;
      if (!availableModels.some((m) => m.modelId === currentModelId)) {
        availableModels.push(advertisedModel(provider, id, model.name));
      }
    }
  }
  if (!availableModels.length && !currentModelId) return null;
  if (!currentModelId) currentModelId = availableModels[0]?.modelId ?? "default";
  return {
    availableModels,
    currentModelId: currentModelId ?? availableModels[0]?.modelId ?? "default"
  };
}
async function emitConfigOptionsUpdate(conn, sessionId, proc) {
  const { configOptions, modes } = await getSessionConfiguration(proc);
  await conn.sessionUpdate({
    sessionId,
    update: { sessionUpdate: "current_mode_update", currentModeId: modes.currentModeId }
  });
  await conn.sessionUpdate({
    sessionId,
    update: {
      sessionUpdate: "config_option_update",
      configOptions
    }
  });
  return configOptions;
}
function advertisedModel(provider, id, rawName) {
  const modelId = `${provider}/${id}`;
  const displayName = String(rawName ?? "").trim() || id;
  return {
    modelId,
    provider,
    // Under its provider group a model shows its own name; only a name that would
    // duplicate the option value falls back to the pi model id.
    name: displayName === modelId ? id : displayName,
    description: null
  };
}
async function setSessionModel(proc, requestedModelId) {
  const requested = requestedModelId.trim();
  const key = (v) => String(v ?? "").trim();
  const match = (models) => models.find((m) => m && `${key(m.provider)}/${key(m.id)}` === requested) ?? // A provider/model value must not resolve to another provider's model with the same id.
  (requested.includes("/") ? void 0 : models.find((m) => m && key(m.id) === requested)) ?? void 0;
  let catalogError;
  let found;
  try {
    const data = await proc.getAvailableModels();
    found = match(Array.isArray(data?.models) ? data.models : []);
  } catch (err) {
    catalogError = err;
  }
  if (found) {
    await proc.setModel(String(found.provider), String(found.id));
    return;
  }
  if (catalogError && !requested.includes("/")) throw catalogError;
  const separator = requested.indexOf("/");
  if (separator < 1 || separator === requested.length - 1) {
    throw RequestError5.invalidParams(`Unknown modelId: ${requestedModelId}`);
  }
  await proc.setModel(requested.slice(0, separator), requested.slice(separator + 1));
}
function isSemver(v) {
  return /^\d+\.\d+\.\d+(?:[-+].+)?$/.test(v);
}
function compareSemver(a, b) {
  const pa = a.split(/[.-]/).slice(0, 3).map((n) => Number(n));
  const pb = b.split(/[.-]/).slice(0, 3).map((n) => Number(n));
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}
var PI_VERSION_TIMEOUT_MS = 2e3;
function isUpdateCheckEnabled(env = process.env) {
  if (env.PI_SKIP_VERSION_CHECK) return false;
  return !["1", "true", "yes"].includes(env.PI_OFFLINE?.toLowerCase() ?? "");
}
function getInstalledPiVersion() {
  const cmd = getPiCommand(process.env.PI_ACP_PI_COMMAND);
  const run = shouldUseShellForPiCommand(cmd) ? crossSpawn3.sync : spawnSync;
  try {
    const res = run(cmd, ["--version"], { encoding: "utf-8", timeout: PI_VERSION_TIMEOUT_MS });
    if (res.status !== 0) return null;
    const version = (String(res.stdout ?? "").trim() || String(res.stderr ?? "").trim()).replace(/^v/i, "");
    return version || null;
  } catch {
    return null;
  }
}
function buildUpdateNotice(installed) {
  try {
    if (!isSemver(installed)) return null;
    const latestRes = spawnSync("npm", ["view", "@earendil-works/pi-coding-agent", "version"], {
      encoding: "utf-8",
      timeout: 800
    });
    const latest = String(latestRes.stdout ?? "").trim().replace(/^v/i, "");
    if (!latest || !isSemver(latest)) return null;
    if (compareSemver(latest, installed) <= 0) return null;
    return `New version available: v${latest} (installed v${installed}). Run: \`npm i -g @earendil-works/pi-coding-agent\``;
  } catch {
    return null;
  }
}
function projectAgentsSkillDirs(cwd) {
  const ancestors = [];
  for (let dir = resolve4(cwd); ; dir = dirname2(dir)) {
    ancestors.push(dir);
    if (dirname2(dir) === dir) break;
  }
  const gitRoot = ancestors.findIndex((dir) => existsSync4(join8(dir, ".git")));
  const searched = gitRoot === -1 ? ancestors : ancestors.slice(0, gitRoot + 1);
  return searched.map((dir) => join8(dir, ".agents", "skills"));
}
function buildStartupInfo(opts) {
  void opts.fileCommands;
  const piCommandInfo = toAvailableCommandsFromPiGetCommands(opts.piCommands, {
    enableSkillCommands: true,
    includeExtensionCommands: true
  }).raw;
  const md = [];
  if (opts.piVersion) {
    md.push(`pi v${opts.piVersion}`);
    md.push("---");
    md.push("");
  }
  const addSection = (title, items) => {
    const cleaned = items.map((s) => s.trim()).filter(Boolean);
    if (!cleaned.length) return;
    md.push(`## ${title}`);
    for (const item of cleaned) md.push(`- ${item}`);
    md.push("");
  };
  const contextItems = [];
  const contextPath = join8(opts.cwd, "AGENTS.md");
  if (existsSync4(contextPath)) contextItems.push(contextPath);
  addSection("Context", contextItems);
  addSection("Additional workspace roots", opts.additionalDirectories ?? []);
  const skillsItems = [];
  const pushSkillFromRoot = (root) => {
    try {
      for (const e of readdirSync3(root)) {
        const p = join8(root, e);
        try {
          const st = statSync2(p);
          if (st.isFile() && e.toLowerCase().endsWith(".md")) {
            skillsItems.push(p);
          }
        } catch {
        }
      }
      const stack = [root];
      while (stack.length) {
        const dir = stack.pop();
        let entries = [];
        try {
          entries = readdirSync3(dir);
        } catch {
          continue;
        }
        for (const name of entries) {
          if (name === "node_modules" || name === ".git") continue;
          const p = join8(dir, name);
          let st;
          try {
            st = statSync2(p);
          } catch {
            continue;
          }
          if (st.isDirectory()) {
            stack.push(p);
          } else if (st.isFile() && name === "SKILL.md") {
            skillsItems.push(p);
          }
        }
      }
    } catch {
    }
  };
  const globalSkillsDir = join8(getAgentDir(), "skills");
  pushSkillFromRoot(globalSkillsDir);
  const legacyAgentsSkillsDir = join8(homedir3(), ".agents", "skills");
  pushSkillFromRoot(legacyAgentsSkillsDir);
  const projectSkillsDir = join8(opts.cwd, ".pi", "skills");
  pushSkillFromRoot(projectSkillsDir);
  for (const dir of projectAgentsSkillDirs(opts.cwd)) {
    if (dir !== legacyAgentsSkillsDir) pushSkillFromRoot(dir);
  }
  for (const command of piCommandInfo) {
    if (command.source !== "skill") continue;
    skillsItems.push(piCommandPath(command) ?? String(command.name ?? ""));
  }
  addSection("Skills", skillsItems);
  const promptsItems = [];
  const promptsDir = join8(getAgentDir(), "prompts");
  try {
    const prompts = readdirSync3(promptsDir).filter((f) => f.endsWith(".md"));
    for (const f of prompts) promptsItems.push(`/${basename(f, ".md")}`);
  } catch {
  }
  for (const command of piCommandInfo) {
    if (command.source === "prompt" && typeof command.name === "string") promptsItems.push(`/${command.name}`);
  }
  addSection("Prompts", promptsItems);
  const extItems = [];
  const extDir = join8(getAgentDir(), "extensions");
  try {
    const exts = readdirSync3(extDir).filter((f) => f.endsWith(".ts") || f.endsWith(".js"));
    for (const f of exts) extItems.push(join8(extDir, f));
  } catch {
  }
  const settingsPaths = [join8(getAgentDir(), "settings.json"), join8(opts.cwd, ".pi", "settings.json")];
  for (const settingsPath of settingsPaths) {
    try {
      const settings = JSON.parse(readFileSync6(settingsPath, "utf-8"));
      const pkgs = Array.isArray(settings?.packages) ? settings.packages : [];
      for (const pkg of pkgs) {
        const s = String(pkg);
        if (s.startsWith("npm:")) {
          extItems.push(`${s}
  - index.ts`);
        } else {
          extItems.push(s);
        }
      }
    } catch {
    }
  }
  addSection("Extensions", extItems);
  if (opts.updateNotice) {
    md.push("---");
    md.push(opts.updateNotice);
    md.push("");
  }
  return md.join("\n").trim() + "\n";
}

// src/acp/connection.ts
var AgentContextClient = class {
  constructor(ctx) {
    this.ctx = ctx;
  }
  sessionUpdate(params) {
    return this.ctx.notify("session/update", params);
  }
  requestPermission(params) {
    return this.ctx.request("session/request_permission", params);
  }
};

// src/acp/v1-app.ts
function createV1AgentApp() {
  const app = createAgentApp({ name: "pi-acp" });
  let impl;
  app.onConnect((connection) => {
    impl = new PiAcpAgent(new AgentContextClient(connection.client));
  });
  function agentImpl(ctx) {
    if (impl) return impl;
    impl = new PiAcpAgent(new AgentContextClient(ctx));
    return impl;
  }
  app.onRequest("initialize", ({ params, client }) => agentImpl(client).initialize(params));
  app.onRequest("authenticate", ({ params, client }) => agentImpl(client).authenticate(params));
  app.onRequest("logout", ({ params, client }) => agentImpl(client).logout(params));
  app.onRequest("session/new", ({ params, client }) => agentImpl(client).newSession(params));
  app.onRequest("session/load", ({ params, client }) => agentImpl(client).loadSession(params));
  app.onRequest("session/resume", ({ params, client }) => agentImpl(client).resumeSession(params));
  app.onRequest("session/fork", ({ params, client }) => agentImpl(client).forkSession(params));
  app.onRequest("session/close", ({ params, client }) => agentImpl(client).closeSession(params));
  app.onRequest("session/list", ({ params, client }) => agentImpl(client).listSessions(params));
  app.onRequest("session/delete", ({ params, client }) => agentImpl(client).deleteSession(params));
  app.onRequest("session/set_mode", ({ params, client }) => agentImpl(client).setSessionMode(params));
  app.onRequest("session/set_config_option", ({ params, client }) => agentImpl(client).setSessionConfigOption(params));
  app.onRequest("session/prompt", ({ params, client }) => agentImpl(client).prompt(params));
  app.onNotification("session/cancel", ({ params, client }) => agentImpl(client).cancel(params));
  return { app, getAgent: () => impl };
}

// src/acp/v2/app.ts
import { agent as createAgentApp2, RequestError as RequestError6 } from "@agentclientprotocol/sdk/experimental/v2/unstable";

// src/acp/v2/translate.ts
function toV2SessionUpdate(update, fallbackMessageId) {
  if (update.sessionUpdate === "state_update") {
    return update;
  }
  switch (update.sessionUpdate) {
    case "user_message_chunk":
    case "agent_message_chunk":
    case "agent_thought_chunk":
      return {
        sessionUpdate: update.sessionUpdate,
        messageId: update.messageId ?? fallbackMessageId,
        content: update.content
      };
    case "tool_call":
    case "tool_call_update":
      return {
        sessionUpdate: "tool_call_update",
        toolCallId: update.toolCallId,
        ...update.title !== void 0 ? { title: update.title } : {},
        ...update.kind !== void 0 ? { kind: update.kind } : {},
        ...update.status !== void 0 ? { status: update.status } : {},
        ...update.content !== void 0 ? { content: toV2ToolCallContent(update.content) } : {},
        ...update.locations !== void 0 ? { locations: update.locations } : {},
        ...update.rawInput !== void 0 ? { rawInput: update.rawInput } : {},
        ...update.rawOutput !== void 0 ? { rawOutput: update.rawOutput } : {}
      };
    case "plan":
      return {
        sessionUpdate: "plan_update",
        plan: { type: "items", planId: "session-plan", entries: update.entries }
      };
    case "usage_update":
      return {
        sessionUpdate: "usage_update",
        used: update.used,
        size: update.size,
        ...update.cost !== void 0 ? { cost: update.cost } : {}
      };
    case "session_info_update":
      if (!update.title && !update.updatedAt) return null;
      return {
        sessionUpdate: "session_info_update",
        title: update.title ?? null,
        updatedAt: update.updatedAt ?? null
      };
    case "available_commands_update":
      return {
        sessionUpdate: "available_commands_update",
        availableCommands: update.availableCommands.map((command) => ({
          type: "command",
          name: command.name,
          description: command.description,
          ...command.input?.hint ? { input: { type: "text", hint: command.input.hint } } : {}
        }))
      };
    case "config_option_update":
      return {
        sessionUpdate: "config_option_update",
        configOptions: toV2ConfigOptions(update.configOptions)
      };
    // v1-only: v2 has no session modes.
    case "current_mode_update":
      return null;
    default:
      return null;
  }
}
function toV2SelectOptions(options) {
  if (!Array.isArray(options)) return options;
  return options.map((entry) => {
    if (!entry || typeof entry !== "object") return entry;
    const record = entry;
    if (!("group" in record) || !Array.isArray(record.options)) return entry;
    const { group, ...rest } = record;
    return { ...rest, groupId: group };
  });
}
function toV2ConfigOptions(options) {
  return options.map((option) => {
    const { id, ...rest } = option;
    const translated = rest.type === "select" ? { ...rest, options: toV2SelectOptions(rest.options) } : rest;
    return { ...translated, configId: id };
  });
}
function toV2ToolCallContent(content) {
  if (!content) return null;
  return content.map((item) => {
    if (item.type === "diff") {
      return {
        type: "diff",
        changes: [
          {
            operation: item.oldText === null ? "add" : "modify",
            path: item.path,
            ...item.oldText !== null ? { oldText: item.oldText } : {},
            newText: item.newText
          }
        ],
        patch: null
      };
    }
    return item;
  });
}

// src/acp/v2/connection.ts
var V2ClientConnection = class {
  constructor(ctx, fallbackMessageId) {
    this.ctx = ctx;
    this.fallbackMessageId = fallbackMessageId;
  }
  fallbackIds = /* @__PURE__ */ new Map();
  async sessionUpdate(params) {
    let fallback = this.fallbackIds.get(params.sessionId);
    if (!fallback) {
      fallback = this.fallbackMessageId();
      this.fallbackIds.set(params.sessionId, fallback);
    }
    const update = toV2SessionUpdate(params.update, fallback);
    if (!update) return;
    await this.ctx.notify("session/update", { sessionId: params.sessionId, update });
  }
  requestPermission(params) {
    const toolCall = params.toolCall;
    const title = typeof toolCall?.title === "string" && toolCall.title ? toolCall.title : "Permission required";
    const description = toolCall?.rawInput === void 0 ? null : JSON.stringify(toolCall.rawInput).slice(0, 500);
    return this.ctx.request("session/request_permission", {
      sessionId: params.sessionId,
      title,
      description,
      options: params.options
    });
  }
};

// src/acp/v2/app.ts
function createV2AgentApp() {
  const app = createAgentApp2({ name: "pi-acp (v2)" });
  let impl;
  const promptCache = /* @__PURE__ */ new Map();
  const connection = (ctx) => new V2ClientConnection(ctx, () => {
    const sessionId = ctx.sessionId;
    return sessionId && impl?.lastMessageId(sessionId) || crypto.randomUUID();
  });
  const agentImpl = (ctx) => {
    impl ??= new PiAcpAgent(connection(ctx), { protocolVersion: 2 });
    return impl;
  };
  app.onConnect((conn) => {
    impl = new PiAcpAgent(connection(conn.client), { protocolVersion: 2 });
  });
  app.onRequest("initialize", async ({ params, client }) => {
    const terminalAuth = params.capabilities?.auth?.terminal != null;
    const result = await agentImpl(client).initialize({
      protocolVersion: 1,
      clientCapabilities: {
        auth: { terminal: terminalAuth },
        _meta: params.capabilities?._meta
      }
    });
    return toV2InitializeResponse(result, terminalAuth);
  });
  app.onRequest("auth/login", async ({ params, client }) => {
    await agentImpl(client).authenticate({ methodId: params.methodId });
    return {};
  });
  app.onRequest("auth/logout", async ({ client }) => {
    await agentImpl(client).logout({});
    return {};
  });
  app.onRequest("session/new", async ({ params, client }) => {
    assertSupportedMcpServers(params.mcpServers);
    const res = await agentImpl(client).newSession({
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
      additionalDirectories: params.additionalDirectories
    });
    return {
      sessionId: res.sessionId,
      configOptions: toV2ConfigOptions(res.configOptions ?? [])
    };
  });
  app.onRequest("session/resume", async ({ params, client }) => {
    const replayFrom = params.replayFrom;
    if (replayFrom && replayFrom.type !== "start") {
      throw RequestError6.invalidParams(`Unsupported replayFrom cursor: ${replayFrom.cursorId ?? replayFrom.type}`);
    }
    const res = await agentImpl(client).resumeSession({
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
      additionalDirectories: params.additionalDirectories
    });
    await client.notify("session/update", {
      sessionId: params.sessionId,
      update: { sessionUpdate: "state_update", state: "idle" }
    });
    return { configOptions: toV2ConfigOptions(res.configOptions ?? []) };
  });
  app.onRequest("session/fork", async ({ params, client }) => {
    const res = await agentImpl(client).forkSession({
      sessionId: params.sessionId,
      cwd: params.cwd,
      cursorId: params.cursorId ?? null,
      mcpServers: params.mcpServers ?? [],
      additionalDirectories: params.additionalDirectories
    });
    return {
      sessionId: res.sessionId,
      configOptions: toV2ConfigOptions(res.configOptions ?? [])
    };
  });
  app.onRequest("session/close", async ({ params, client }) => {
    await agentImpl(client).closeSession({ sessionId: params.sessionId });
    return {};
  });
  app.onRequest("session/list", async ({ params, client }) => {
    const res = await agentImpl(client).listSessions({
      cwd: params.cwd,
      cursor: params.cursor
    });
    return { sessions: res.sessions, nextCursor: res.nextCursor ?? null };
  });
  app.onRequest("session/delete", async ({ params, client }) => {
    await agentImpl(client).deleteSession({ sessionId: params.sessionId });
    return {};
  });
  app.onRequest("session/set_config_option", async ({ params, client }) => {
    const res = await agentImpl(client).setSessionConfigOption({
      sessionId: params.sessionId,
      configId: params.configId,
      value: params.value
    });
    return { configOptions: toV2ConfigOptions(res.configOptions ?? []) };
  });
  app.onRequest("session/prompt", async ({ params, client }) => {
    assertSupportedPrompt(params.prompt);
    const key = params.idempotencyKey ? `${params.sessionId}:${params.idempotencyKey}` : void 0;
    const fingerprint = JSON.stringify(params.prompt);
    const cached = key ? promptCache.get(key) : void 0;
    if (cached) {
      return cached.response;
    }
    const userMessageId = crypto.randomUUID();
    await client.notify("session/update", {
      sessionId: params.sessionId,
      update: { sessionUpdate: "user_message", messageId: userMessageId, content: params.prompt }
    });
    const agent = agentImpl(client);
    const promptText = params.prompt.filter((block) => block.type === "text").map((block) => block.text).join("\n");
    const builtin = agent.isBuiltinCommand(promptText);
    if (builtin) {
      await client.notify("session/update", {
        sessionId: params.sessionId,
        update: { sessionUpdate: "state_update", state: "running" }
      });
    }
    const res = await agent.prompt({
      sessionId: params.sessionId,
      prompt: params.prompt
    });
    if (builtin) {
      await client.notify("session/update", {
        sessionId: params.sessionId,
        update: { sessionUpdate: "state_update", state: "idle", stopReason: res.stopReason }
      });
    }
    const response = { messageId: userMessageId };
    if (key) promptCache.set(key, { fingerprint, response });
    return response;
  });
  app.onNotification("session/cancel", ({ params, client }) => {
    return agentImpl(client).cancel({ sessionId: params.sessionId });
  });
  return { app, getAgent: () => impl };
}
var SUPPORTED_MCP_TRANSPORTS = /* @__PURE__ */ new Set(["stdio", "http"]);
function assertSupportedMcpServers(servers) {
  const seen = /* @__PURE__ */ new Set();
  for (const server of servers ?? []) {
    const transport = server.type ?? "stdio";
    if (!SUPPORTED_MCP_TRANSPORTS.has(transport)) {
      throw RequestError6.invalidParams(`Unsupported MCP transport: ${transport}`);
    }
    const name = server.name ?? "";
    if (seen.has(name)) {
      throw RequestError6.invalidParams(`Duplicate MCP server name: ${name}`);
    }
    seen.add(name);
  }
}
var SUPPORTED_PROMPT_BLOCKS = /* @__PURE__ */ new Set(["text", "image", "resource_link", "resource"]);
function assertSupportedPrompt(blocks) {
  for (const block of blocks) {
    if (!SUPPORTED_PROMPT_BLOCKS.has(block?.type)) {
      throw RequestError6.invalidParams(`Unsupported prompt content type: ${block?.type}`);
    }
  }
}
function toV2InitializeResponse(res, terminalAuth) {
  const authMethods = terminalAuth ? (res.authMethods ?? []).map((method) => {
    const source = method;
    return {
      type: "terminal",
      methodId: source.id ?? source.methodId ?? "pi_terminal_login",
      name: source.name,
      ...source.description ? { description: source.description } : {},
      args: ["--terminal-login"],
      env: []
    };
  }) : void 0;
  return {
    protocolVersion: 2,
    info: res.agentInfo ?? { name: "pi-acp", title: "pi ACP adapter", version: "0.0.0" },
    capabilities: {
      session: {
        prompt: { image: {}, embeddedContext: {} },
        mcp: { stdio: {}, http: {} },
        delete: {},
        additionalDirectories: {},
        fork: {}
      }
    },
    ...authMethods ? { authMethods } : {}
  };
}

// src/index.ts
if (process.argv.includes("--version") || process.argv.includes("-v")) {
  process.stdout.write(`${packageInfo.version}
`);
  process.exit(0);
}
if (process.argv.includes("--help") || process.argv.includes("-h")) {
  process.stdout.write(
    [
      "pi-acp \u2014 ACP adapter for the pi coding agent",
      "",
      "Usage:",
      "  pi-acp                  speak ACP over stdio (launched by an ACP client)",
      "  pi-acp --terminal-login launch pi in this terminal for login/setup",
      "  pi-acp --version        print the adapter version",
      "  pi-acp --help           print this help",
      ""
    ].join("\n")
  );
  process.exit(0);
}
if (process.argv.includes("--terminal-login")) {
  const { spawnSync: spawnSync2 } = await import("child_process");
  const cmd = getPiCommand(process.env.PI_ACP_PI_COMMAND);
  const res = spawnSync2(cmd, [], {
    stdio: "inherit",
    env: process.env,
    shell: shouldUseShellForPiCommand(cmd)
  });
  if (res.error && res.error.code === "ENOENT") {
    process.stderr.write(
      `pi-acp: could not start pi (command not found: ${cmd}). Install it via \`npm install -g @earendil-works/pi-coding-agent\` or ensure \`pi\` is on your PATH.
`
    );
    process.exit(1);
  }
  process.exit(typeof res.status === "number" ? res.status : 1);
}
var writable = new WritableStream({
  write(chunk) {
    return new Promise((resolve5) => {
      if (process.stdout.destroyed || !process.stdout.writable) return resolve5();
      try {
        process.stdout.write(chunk, (err) => {
          void err;
          resolve5();
        });
      } catch {
        resolve5();
      }
    });
  }
});
var readable = new ReadableStream({
  start(controller) {
    process.stdin.on("data", (chunk) => controller.enqueue(new Uint8Array(chunk)));
    process.stdin.on("end", () => controller.close());
    process.stdin.on("error", (err) => controller.error(err));
  }
});
var stream = ndJsonStream(writable, readable);
var v1 = createV1AgentApp();
var v2 = createV2AgentApp();
var router = agentProtocolRouter().withV1(v1.app).withV2(v2.app);
router.connect(stream);
function shutdown() {
  try {
    v1.getAgent()?.dispose();
    v2.getAgent()?.dispose();
  } catch {
  }
  try {
    process.exit(0);
  } catch {
  }
}
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
process.stdin.resume();
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdout.on("error", () => {
  try {
    process.exit(0);
  } catch {
  }
});
//# sourceMappingURL=index.js.map