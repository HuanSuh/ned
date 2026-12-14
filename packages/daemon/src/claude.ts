import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "./config.js";
import { recordCost, type CostJob } from "./costs.js";
import { claudeBin, noteClaudeOk, noteClaudeOutdated, outdatedFromRun, outdatedSkip, trackClaudeProcess } from "./claude-cli.js";
import { log, NED_HOME } from "./paths.js";

/** `claude` processes in flight (GET /api/state `claude_running` — Ned.app waits for 0 before an automatic restart). */
export { claudeRunning } from "./claude-cli.js";

export interface ClaudeRunResult {
  ok: boolean;
  text: string;
  cost_usd: number;
  num_turns: number;
  duration_ms: number;
  error?: string;
  /** The argv the answering `claude` actually ran with (after a connector fallback: the full args). */
  argv?: string[];
  /** Session id of the answering run (result line, else its system/init) — `--resume` continues it. */
  session_id?: string;
  /** Stopped through ClaudeStreamHooks.signal. */
  aborted?: boolean;
}

/** Live hooks for a streaming caller (chat): every parsed stream-json line, and an abort signal (→ SIGTERM). */
export interface ClaudeStreamHooks {
  onEvent?: (j: Record<string, unknown>) => void;
  signal?: AbortSignal;
}

/** `NED_NO_LLM=1` makes heartbeats skip `claude -p` entirely (tests, dry runs). */
export function llmDisabled(): boolean {
  return process.env.NED_NO_LLM === "1";
}

/**
 * What a heartbeat sees when the LLM is disabled: a clean NED_OK with zero cost, or the briefing JSON
 * in `NED_NO_LLM_RESULT` (tests: exercise the UPDATE path without calling claude).
 */
export function noLlmResult(): ClaudeRunResult {
  const text = process.env.NED_NO_LLM_RESULT || '{"status":"NED_OK"}';
  return { ok: true, text, cost_usd: 0, num_turns: 0, duration_ms: 0 };
}

export interface ClaudeRunOptions {
  /** `--allowedTools` entries. Empty → the flag is omitted (nothing pre-approved). */
  allowedTools: string[];
  maxTurns: number;
  model?: string | null;
  timeoutMs?: number;
  /** Default `plan` (read-only). Action runs and the chat use `dontAsk`: anything not in allowedTools is denied, never prompted. */
  permissionMode?: "plan" | "dontAsk";
  /** `--tools`: restrict the built-in tool set (e.g. ["ToolSearch"], or [] = no built-ins). Omitted = default set. */
  tools?: string[];
  /**
   * Skip the user's settings (hooks, plugins), every MCP server and slash commands/skills. Only for no-tool runs whose
   * whole input is in the prompt: cuts `claude -p` start-up from ~40s to ~4s (measured, see drafts fast path).
   */
  isolated?: boolean;
  /** `--effort`; omitted = the CLI default. */
  effort?: "low" | "medium" | "high";
  /** Record this run's cost under that job in ~/.ned/costs.json (daily budget, GET /api/costs). Not part of argv. */
  job?: CostJob;
  /**
   * Skip the user's hooks/plugins/skills but keep the claude.ai connectors (FAST_STARTUP_ARGS, docs/claude-startup.md).
   * Omitted = `config.claude_fast_startup` (default on). Ignored when `isolated` (that already skips more).
   */
  fastStartup?: boolean;
  /** `--resume <session id>`: continue that conversation (chat). */
  resume?: string;
  /** `--append-system-prompt` (chat: persona + rules + fresh context on every turn, also on resume). */
  appendSystemPrompt?: string;
  /** `--include-partial-messages`: stream_event text deltas (chat). */
  includePartial?: boolean;
  /**
   * Extra settings for this run (chat: the PreToolUse guard hook, src/chat-guard-policy.ts), passed inline with `--settings`.
   * Replaces the fast-startup settings document: the user's plugins are still turned off on a fast run, but
   * `disableAllHooks` is NOT set (it would switch this run's own hook off too) — so the user's settings hooks run as well.
   */
  settingsExtra?: Record<string, unknown>;
  /** Working folder of the `claude` process (chat: an empty folder, see CHAT_CWD). Not part of argv. */
  cwd?: string;
}

/**
 * Fast start-up for connector runs (measured in docs/claude-startup.md): an extra `--settings` file layered over the
 * user's own settings that sets `disableAllHooks` (the user's hooks — one Stop hook alone cost ~10s per call — and every
 * plugin hook) and turns each of the user's enabled plugins off (their MCP servers, skills and agents leave the system
 * prompt), plus `--disable-slash-commands`. The user's settings still load (model, effortLevel, env), and so do the
 * claude.ai connectors and `~/.claude.json` MCP servers (Sentry). NOT `--setting-sources ""` (measured: drops every MCP
 * server incl. the connectors) and NOT `--strict-mcp-config` (drops the connectors). The user's ~/.claude is never written.
 */
export const FAST_SETTINGS_PATH = path.join(NED_HOME, "claude-settings.json");

/** `enabledPlugins` keys the user has on, from ~/.claude/settings.json and settings.local.json (read-only). */
function userEnabledPlugins(): string[] {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const on = new Set<string>();
  for (const f of ["settings.json", "settings.local.json"]) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as { enabledPlugins?: Record<string, unknown> };
      for (const [k, v] of Object.entries(j.enabledPlugins ?? {})) if (v) on.add(k);
    } catch {
      /* missing / unreadable: nothing to turn off from it */
    }
  }
  return [...on].sort();
}

/** The fast settings document (exported for tests/docs): hooks off + every user plugin off. */
export function fastSettings(): { disableAllHooks: true; enabledPlugins: Record<string, false> } {
  return { disableAllHooks: true, enabledPlugins: Object.fromEntries(userEnabledPlugins().map((k) => [k, false as const])) };
}

/**
 * Write `$NED_HOME/claude-settings.json` when its content changed (a plugin the user enabled since gets turned off too)
 * and return the argv for a fast run. Called per run: two small reads, a write only on change.
 */
export function fastStartupArgs(): string[] {
  const body = JSON.stringify(fastSettings(), null, 2) + "\n";
  try {
    if (!fs.existsSync(FAST_SETTINGS_PATH) || fs.readFileSync(FAST_SETTINGS_PATH, "utf8") !== body) {
      fs.mkdirSync(NED_HOME, { recursive: true });
      const tmp = `${FAST_SETTINGS_PATH}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, body); // exact `body`, so the next call's comparison matches
      fs.renameSync(tmp, FAST_SETTINGS_PATH);
    }
    return ["--settings", FAST_SETTINGS_PATH, "--disable-slash-commands"];
  } catch {
    // Can't write the file (read-only home?): the same JSON inline works too.
    return ["--settings", body.trim(), "--disable-slash-commands"];
  }
}

/** Set once a fast run came up without any claude.ai connector: every later run in this process uses the full args. */
let fastStartupBroken = false;

/** `config.claude_fast_startup` (false only when explicitly false), unless this process already fell back. */
export function fastStartupEnabled(): boolean {
  if (fastStartupBroken) return false;
  try {
    return (loadConfig() as { claude_fast_startup?: unknown }).claude_fast_startup !== false;
  } catch {
    return true;
  }
}

/** The exact argv `runClaude` spawns `claude` with (exported so action runs can log / test it). */
export function buildClaudeArgs(opts: ClaudeRunOptions): string[] {
  const fast = !opts.isolated && (opts.fastStartup ?? fastStartupEnabled());
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", opts.permissionMode ?? "plan", "--max-turns", String(opts.maxTurns)];
  if (opts.tools) args.push("--tools", opts.tools.join(","));
  if (opts.allowedTools.length) args.push("--allowedTools", ...opts.allowedTools);
  if (opts.model) args.push("--model", opts.model);
  if (opts.effort) args.push("--effort", opts.effort);
  if (opts.resume) args.push("--resume", opts.resume);
  if (opts.appendSystemPrompt) args.push("--append-system-prompt", opts.appendSystemPrompt);
  if (opts.includePartial) args.push("--include-partial-messages");
  if (opts.isolated) args.push("--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--disable-slash-commands");
  else if (opts.settingsExtra) {
    // With its own hooks the run can't take disableAllHooks (verified: it switches `--settings` hooks off too) — plugins
    // still go off. Without hooks (chat with guard off: just permissions.deny) the full fast settings apply.
    const base = fast ? ("hooks" in opts.settingsExtra ? { enabledPlugins: fastSettings().enabledPlugins } : fastSettings()) : {};
    const doc = { ...base, ...opts.settingsExtra };
    args.push("--settings", JSON.stringify(doc), "--disable-slash-commands");
  } else if (fast) args.push(...fastStartupArgs());
  return args;
}

/** Does this run expect claude.ai connector tools (so a fast start without them must fall back)? */
function wantsConnectors(opts: ClaudeRunOptions): boolean {
  return opts.allowedTools.some((t) => t.startsWith("mcp__claude_ai_"));
}

/**
 * Run `claude -p` headless with a prompt. Read-only by construction:
 * plan permission mode + an explicit allow-list of read tools (callers may narrow further, see ClaudeRunOptions).
 * Fast start-up (fastStartupArgs) is the default for connector runs; if such a run starts without a single claude.ai
 * connector in its MCP server list it is killed right at init (no API spend) and re-run with the full args, and the
 * rest of this process stays on the full args.
 */
export async function runClaude(prompt: string, opts: ClaudeRunOptions, hooks: ClaudeStreamHooks = {}): Promise<ClaudeRunResult> {
  const fast = !opts.isolated && (opts.fastStartup ?? fastStartupEnabled());
  const guard = fast && wantsConnectors(opts);
  let argv = buildClaudeArgs({ ...opts, fastStartup: fast });
  const bin = claudeBin();
  // Known-outdated CLI (src/claude-cli.ts): answer at once instead of hitting the same "unknown option" per source.
  const skip = outdatedSkip(bin);
  if (skip) return { ok: false, text: "", cost_usd: 0, num_turns: 0, duration_ms: 0, error: skip, argv };
  let r = await spawnClaude(bin, prompt, argv, opts.timeoutMs, guard, hooks, opts.cwd);
  if (r.noConnectors && !hooks.signal?.aborted) {
    fastStartupBroken = true;
    log(`claude -p: fast start-up came up without claude.ai connectors (${r.mcp_servers?.join(", ") || "no MCP servers"}) — falling back to full settings for this daemon run`);
    argv = buildClaudeArgs({ ...opts, fastStartup: false });
    r = await spawnClaude(bin, prompt, argv, opts.timeoutMs, false, hooks, opts.cwd);
  }
  if (r.outdated) r.error = `claude CLI 가 너무 오래됨 (${bin}: ${noteClaudeOutdated(bin, r.outdated)}) — ${(r.error ?? "").trim().slice(0, 200)}`;
  else if (r.ok || r.sawStream) noteClaudeOk(); // it parsed our argv and started a session
  if (opts.job && r.cost_usd > 0) recordCost(opts.job, r.cost_usd);
  const { noConnectors: _n, mcp_servers: _m, outdated: _o, sawStream: _s, ...res } = r;
  return { ...res, argv };
}

interface SpawnResult extends ClaudeRunResult {
  /** Killed at init: the MCP server list had no claude.ai connector (only when `guardConnectors`). */
  noConnectors?: boolean;
  /** `name:status` of every MCP server in the init event. */
  mcp_servers?: string[];
  /** A `system/init` or `result` line came back (the CLI accepted the argv). */
  sawStream?: boolean;
  /** The option an outdated CLI rejected (outdatedFromRun: no stream + exit ≠ 0 + anchored stderr error). */
  outdated?: string;
}

/**
 * Spawn `claude` with `--output-format stream-json --verbose` (args from buildClaudeArgs): the `result` line carries the
 * same fields as `--output-format json`, and the `system/init` line lists the MCP servers so a connector-less start can
 * be cut before the first API call. A server still `pending` at init counts as present (connectors attach late).
 */
function spawnClaude(bin: string, prompt: string, args: string[], timeoutMs: number | undefined, guardConnectors: boolean, hooks: ClaudeStreamHooks = {}, cwd?: string): Promise<SpawnResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    // Long list answers (Slack items + all + watch channels) can exceed the CLI's default output cap and come back
    // cut off mid-JSON; ask for the model's full budget unless the user pinned their own.
    const env = { CLAUDE_CODE_MAX_OUTPUT_TOKENS: "32000", ...process.env, NED_CHILD: "1" };
    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"], env, ...(cwd ? { cwd } : {}) });
    trackClaudeProcess(child);
    let buf = "";
    let lastText = "";
    let err = "";
    let result: Record<string, unknown> | null = null;
    let servers: string[] | undefined;
    let noConnectors = false;
    let settled = false;
    let sessionId: string | undefined;
    let aborted = false;
    const finish = (r: SpawnResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      hooks.signal?.removeEventListener("abort", onAbort);
      resolve({ ...r, session_id: r.session_id ?? sessionId, ...(aborted ? { aborted: true } : {}) });
    };
    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      log(`claude -p timed out after ${timeoutMs}ms`);
      // Escalate if SIGTERM is ignored or grandchildren hold the pipes open.
      killTimer = setTimeout(() => {
        child.kill("SIGKILL");
        finish({ ok: false, text: lastText, cost_usd: 0, num_turns: 0, duration_ms: Date.now() - started, error: err || "timeout", mcp_servers: servers });
      }, 10_000);
    }, timeoutMs ?? 10 * 60_000);
    // Stop (chat): SIGTERM now, SIGKILL if it lingers; answer right away with what streamed so far.
    function onAbort() {
      if (settled) return;
      aborted = true;
      child.kill("SIGTERM");
      setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, 5_000).unref?.();
      child.stdout.destroy();
      child.stderr.destroy();
      finish({ ok: false, text: lastText, cost_usd: Number((result as Record<string, unknown> | null)?.total_cost_usd ?? 0), num_turns: 0, duration_ms: Date.now() - started, error: "aborted", mcp_servers: servers });
    }
    if (hooks.signal?.aborted) queueMicrotask(onAbort);
    else hooks.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (e) => finish({ ok: false, text: "", cost_usd: 0, num_turns: 0, duration_ms: Date.now() - started, error: `spawn claude: ${e.message}` }));
    child.stdin.on("error", () => { /* EPIPE after an early kill */ });
    const onLine = (line: string) => {
      let j: Record<string, unknown>;
      try {
        j = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (typeof j.session_id === "string" && (j.type === "result" || (j.type === "system" && j.subtype === "init"))) sessionId = j.session_id;
      try {
        hooks.onEvent?.(j);
      } catch {
        /* a listener bug must not break the run */
      }
      if (j.type === "result") result = j;
      else if (j.type === "assistant") {
        const content = (j.message as { content?: { type?: string; text?: string }[] } | undefined)?.content ?? [];
        const t = content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
        if (t) lastText = t;
      } else if (j.type === "system" && j.subtype === "init" && !servers) {
        const list = Array.isArray(j.mcp_servers) ? (j.mcp_servers as { name?: unknown; status?: unknown }[]) : [];
        servers = list.map((s) => `${String(s.name)}:${String(s.status)}`);
        if (guardConnectors && !list.some((s) => String(s.name).startsWith("claude.ai "))) {
          // Answer now: a killed CLI's grandchildren (hooks, MCP servers) may hold stdout open and delay "close".
          noConnectors = true;
          child.kill("SIGTERM");
          child.stdout.destroy();
          child.stderr.destroy();
          finish({ ok: false, text: "", cost_usd: 0, num_turns: 0, duration_ms: Date.now() - started, error: "no claude.ai connectors", noConnectors, mcp_servers: servers });
        }
      }
    };
    child.stdout.setEncoding("utf8"); // multi-byte chars (Korean) can straddle chunk boundaries
    child.stdout.on("data", (s: string) => {
      buf += s;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        onLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => (err += d));
    child.on("close", (code) => {
      if (settled) return; // already answered (connector guard, spawn error, SIGKILL escalation)
      if (buf.trim()) onLine(buf);
      const duration_ms = Date.now() - started;
      const j = result as Record<string, unknown> | null;
      if (j) {
        finish({
          ok: !j.is_error && code === 0,
          text: String(j.result ?? ""),
          cost_usd: Number(j.total_cost_usd ?? 0),
          num_turns: Number(j.num_turns ?? 0),
          duration_ms,
          error: j.is_error ? String(j.result) : code !== 0 ? err || `exit ${code}` : undefined,
          mcp_servers: servers,
          sawStream: true,
        });
      } else {
        // No result line: the last assistant text (if any) is the useful diagnostic, not the stream (init line is huge).
        const sawStream = servers !== undefined;
        const outdated = outdatedFromRun({ sawStream, exitCode: code, stderr: err }) ?? undefined;
        finish({ ok: false, text: lastText, cost_usd: 0, num_turns: 0, duration_ms, error: err || `exit ${code}`, mcp_servers: servers, sawStream, ...(outdated ? { outdated } : {}) });
      }
    });
    child.stdin.end(prompt);
  });
}

/** Extract the first JSON object from model text (handles ```json fences and prose around it). */
export function extractJson<T>(text: string): T | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidates = [fenced?.[1], text];
  for (const c of candidates) {
    if (!c) continue;
    const start = c.indexOf("{");
    const end = c.lastIndexOf("}");
    if (start < 0 || end <= start) continue;
    try {
      return JSON.parse(c.slice(start, end + 1)) as T;
    } catch {
      /* try next */
    }
  }
  // Seen live (agenda[slack], 2026-11-06): a long list answer cut off mid-item by the model's output cap. Keep what
  // arrived instead of dropping the whole source: close the dangling string / arrays / objects and parse again.
  for (const c of candidates) {
    const start = c?.indexOf("{") ?? -1;
    if (!c || start < 0) continue;
    try {
      const j = JSON.parse(repairJson(c.slice(start))) as T;
      if (j && typeof j === "object" && Object.keys(j).length > 0) return j; // a bare `{` repaired to `{}` says nothing
    } catch {
      /* try next */
    }
  }
  return null;
}

/**
 * Best-effort completion of a JSON document that stopped mid-stream: drops the trailing partial token (a bare key,
 * a key without its value, a half-written number / literal, a dangling comma), closes an open string, then closes
 * every open array / object. The result may still fail to parse — callers must try/catch.
 */
export function repairJson(s: string): string {
  const closers: string[] = [];
  let inStr = false;
  let esc = false;
  for (const ch of s) {
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") closers.push("}");
    else if (ch === "[") closers.push("]");
    else if (ch === "}" || ch === "]") closers.pop();
  }
  let out = s.trimEnd();
  if (inStr) out += '"';
  const inObject = closers[closers.length - 1] === "}";
  const str = '"(?:[^"\\\\]|\\\\.)*"';
  if (inObject) {
    // `"key": tru` / `"key":` → drop the pair; `{"key"` / `,"key"` → drop the bare key.
    out = out.replace(new RegExp(`,?\\s*${str}\\s*:\\s*[A-Za-z0-9.+-]*$`), "");
    out = out.replace(new RegExp(`([{,])\\s*${str}$`), "$1");
  } else {
    // In an array: a half-written number / literal after a comma.
    out = out.replace(/,\s*[A-Za-z0-9.+-]+$/, "");
  }
  out = out.replace(/,\s*$/, "");
  return out + closers.reverse().join("");
}
