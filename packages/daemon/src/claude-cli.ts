/**
 * Which `claude` the daemon runs, and is it new enough?
 *
 * Seen live: two installs side by side (a stale npm-global 1.x and a current 2.x). The daemon came up with the 1.x one
 * first on PATH, every `claude -p` failed with `error: unknown option '--tools'` for days, and nothing told the user.
 * So:
 * - `claudeBin()`: `NED_CLAUDE_BIN` (Ned.app passes the claude it picked, by version) when executable, else the first
 *   `claude` on PATH — every spawn (runClaude, the setup probe) uses this one path.
 * - An "unknown option / unknown command" answer marks the CLI outdated (path, `claude --version` once per binary,
 *   first/last seen). The home line and 시작하기 show it; the next successful run clears it.
 * - While marked outdated, runClaude skips spawning the same binary for `OUTDATED_SKIP_MS` (one real try per window,
 *   at once when the binary on disk changed) — so one cycle's sources don't each hit the same error.
 * - Start-up: `checkClaudeCli()` reads `claude --version`; below `MIN_CLAUDE_VERSION` it is marked outdated right away.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { log } from "./paths.js";

/**
 * Lowest version shown as required. The flags Ned passes (`--tools`, `--effort`, `--disable-slash-commands`…) are all
 * in the 2.x line; 1.x does not know `--tools`. A newer flag a 2.x build lacks is still caught by the unknown-option
 * check (the message then names that option).
 */
export const MIN_CLAUDE_VERSION = "2.0.0";
/** While outdated: at most one real `claude` spawn per binary per window (the rest answer at once). */
export const OUTDATED_SKIP_MS = 10 * 60_000;
const VERSION_TIMEOUT_MS = 15_000;

/** `NED_CLAUDE_BIN` if it is an executable file, else the first executable `claude` on PATH, else bare "claude". */
export function claudeBin(env: NodeJS.ProcessEnv = process.env): string {
  const pinned = env.NED_CLAUDE_BIN;
  if (pinned && isExec(pinned)) return pinned;
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, "claude");
    if (isExec(p)) return p;
  }
  return "claude";
}

function isExec(p: string): boolean {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** "2.1.334 (Claude Code)" → [2, 1, 334]; null when the output has no dotted version. */
export function parseClaudeVersion(out: string): number[] | null {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(out);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
}

/** <0 / 0 / >0 like a comparator, on dotted versions ("1.0.83" vs "2.0.0"). */
export function compareVersions(a: string | number[], b: string | number[]): number {
  const pa = Array.isArray(a) ? a : parseClaudeVersion(a) ?? [];
  const pb = Array.isArray(b) ? b : parseClaudeVersion(b) ?? [];
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/**
 * The option / command an old CLI rejected ("--tools") from its **stderr**, or null. Anchored to a line that starts
 * with commander's own `error: unknown option '…'` — a warning that merely mentions "unknown option" mid-line, or a
 * model answer quoting it, does not count.
 */
export function outdatedOption(stderr: string | undefined | null): string | null {
  if (!stderr) return null;
  const m = /^error: unknown (option|command) ['"`]?([^'"`\s]+)/m.exec(stderr);
  return m ? m[2] : null;
}

/**
 * An outdated-CLI verdict needs all three: (a) not one `system/init` or `result` line came back (the CLI never
 * started a session), (b) it exited non-zero, (c) its stderr has the anchored commander error. Anything else is an
 * ordinary failure (an `is_error` result whose text says "unknown option", a stray warning…).
 */
export function outdatedFromRun(r: { sawStream: boolean; exitCode: number | null | undefined; stderr: string | undefined }): string | null {
  if (r.sawStream || typeof r.exitCode !== "number" || r.exitCode === 0) return null;
  return outdatedOption(r.stderr);
}

/** `claude` processes this daemon has running (runClaude + 시작하기 probe) — GET /api/state `claude_running`. */
let running = 0;
export function claudeRunning(): number {
  return running;
}
/** Count a spawned claude until it exits (or fails to spawn). */
export function trackClaudeProcess(child: { once(ev: "exit" | "error", fn: () => void): unknown }): void {
  running++;
  let counted = true;
  const done = () => { if (counted) { counted = false; running--; } };
  child.once("exit", done);
  child.once("error", done);
}

export interface ClaudeCliView {
  /** ok = version ≥ minimum (or runs work); outdated = see reason; missing = no claude found; unknown = not checked / unreadable. */
  status: "ok" | "outdated" | "missing" | "unknown";
  path: string | null;
  version: string | null;
  min: string;
  /** Why outdated: "unknown option '--tools'" or "version 1.0.83 < 2.0.0". */
  reason?: string;
  /** First / last time it was seen outdated (ms). */
  detected_at?: number;
  last_at?: number;
  /** claude runs skipped since (OUTDATED_SKIP_MS window). */
  skipped?: number;
  /** What to do, one line. */
  fix?: string;
}

interface Outdated { path: string; reason: string; detected_at: number; last_at: number; tried_at: number; skipped: number; ident: string }

let outdated: Outdated | null = null;
/** version per binary identity (realpath + mtime + size): `claude --version` runs once per installed build. */
const versions = new Map<string, string | null>();
let lastCheck: { path: string | null; status: ClaudeCliView["status"]; version: string | null } | null = null;

/** Tests: forget everything. */
export function resetClaudeCli(): void {
  outdated = null;
  versions.clear();
  lastCheck = null;
}

function ident(p: string): string {
  try {
    const real = fs.realpathSync(p);
    const st = fs.statSync(real);
    return `${real}:${st.mtimeMs}:${st.size}`;
  } catch {
    return `${p}:missing`;
  }
}

/** `claude --version` for that binary, cached per identity; null when it cannot be read. */
export function claudeVersionOf(bin: string): Promise<string | null> {
  const key = ident(bin);
  if (versions.has(key)) return Promise.resolve(versions.get(key)!);
  return new Promise((resolve) => {
    execFile(bin, ["--version"], { timeout: VERSION_TIMEOUT_MS, env: { ...process.env, NED_CHILD: "1" } }, (e, stdout, stderr) => {
      const v = parseClaudeVersion(String(stdout ?? ""));
      const ver = v ? v.join(".") : null;
      if (!ver) log(`claude --version (${bin}) unreadable: ${e ? (e as Error).message.split("\n")[0] : String(stderr || stdout).trim().slice(0, 120) || "empty"}`);
      versions.set(key, ver);
      resolve(ver);
    });
  });
}

export const FIX_TEXT = "옛 claude 설치를 지우거나(예: npm 전역 `npm rm -g @anthropic-ai/claude-code`) 새 claude 를 PATH 앞에 두고 Ned 를 다시 시작";

/**
 * A run answered "unknown option/command": mark the CLI outdated (first time: log + read its version in the
 * background). Returns the reason text.
 */
export function noteClaudeOutdated(bin: string, option: string, now = Date.now()): string {
  const reason = `unknown option '${option}'`;
  const id = ident(bin);
  if (outdated && outdated.ident === id) {
    outdated.last_at = now;
    outdated.reason = reason;
    return reason;
  }
  outdated = { path: bin, reason, detected_at: now, last_at: now, tried_at: now, skipped: 0, ident: id };
  log(`claude CLI outdated: ${bin} rejected ${option} — claude runs pause for ${OUTDATED_SKIP_MS / 60_000} min at a time until it is replaced (${FIX_TEXT})`);
  void claudeVersionOf(bin);
  return reason;
}

/** A run went through: whatever was outdated is not any more. */
export function noteClaudeOk(): void {
  if (!outdated) return;
  log(`claude CLI ok again (${outdated.path}) — outdated mark cleared`);
  outdated = null;
}

/**
 * Before a spawn: the skip message when this binary is marked outdated and was tried within OUTDATED_SKIP_MS, else
 * null (and the spawn counts as this window's try). A changed binary on disk (update / other install) → try now.
 */
export function outdatedSkip(bin: string, now = Date.now()): string | null {
  if (!outdated) return null;
  if (outdated.path !== bin || outdated.ident !== ident(bin)) return null;
  if (now - Math.max(outdated.last_at, outdated.tried_at) >= OUTDATED_SKIP_MS) {
    outdated.tried_at = now;
    return null;
  }
  outdated.skipped++;
  return `claude CLI 가 너무 오래됨 (${outdated.path}: ${outdated.reason}) — 실행 건너뜀`;
}

/** The current verdict without running anything (GET /api/state: non-null only when outdated). */
export function claudeCliOutdated(): ClaudeCliView | null {
  if (!outdated) return null;
  return {
    status: "outdated",
    path: outdated.path,
    version: versions.get(outdated.ident) ?? null,
    min: MIN_CLAUDE_VERSION,
    reason: outdated.reason,
    detected_at: outdated.detected_at,
    last_at: outdated.last_at,
    skipped: outdated.skipped,
    fix: FIX_TEXT,
  };
}

/** Last checkClaudeCli result merged with the live outdated mark (GET /api/setup). */
export function claudeCliView(): ClaudeCliView {
  const o = claudeCliOutdated();
  if (o) return o;
  if (!lastCheck) return { status: "unknown", path: null, version: null, min: MIN_CLAUDE_VERSION };
  return { status: lastCheck.status, path: lastCheck.path, version: lastCheck.version, min: MIN_CLAUDE_VERSION, ...(lastCheck.status === "missing" ? { fix: "claude CLI 설치 후 Ned 를 다시 시작" } : {}) };
}

/**
 * `claude --version` of the binary the daemon runs (daemon start, 시작하기). Below MIN_CLAUDE_VERSION → marked
 * outdated at once; at or above it, a version-only mark is cleared (an unknown-option mark stays until a run works).
 */
export async function checkClaudeCli(env: NodeJS.ProcessEnv = process.env, now = Date.now()): Promise<ClaudeCliView> {
  const bin = claudeBin(env);
  if (bin === "claude") {
    lastCheck = { path: null, status: "missing", version: null };
    return claudeCliView();
  }
  const version = await claudeVersionOf(bin);
  if (version && compareVersions(version, MIN_CLAUDE_VERSION) < 0) {
    const reason = `version ${version} < ${MIN_CLAUDE_VERSION}`;
    const id = ident(bin);
    if (!outdated || outdated.ident !== id) {
      outdated = { path: bin, reason, detected_at: now, last_at: now, tried_at: now, skipped: 0, ident: id };
      log(`claude CLI outdated: ${bin} v${version} < ${MIN_CLAUDE_VERSION} (${FIX_TEXT})`);
    }
  } else if (version && outdated?.reason.startsWith("version ")) {
    outdated = null;
  }
  lastCheck = { path: bin, status: version ? (compareVersions(version, MIN_CLAUDE_VERSION) < 0 ? "outdated" : "ok") : "unknown", version };
  return claudeCliView();
}

/** One line for logs / `ned setup-check`. */
export function formatClaudeCli(v: ClaudeCliView): string {
  if (v.status === "outdated") return `✗ claude CLI         너무 오래됨 — ${v.path} v${v.version ?? "?"} (${v.reason}), 필요 ≥ ${v.min} → ${v.fix}`;
  if (v.status === "missing") return "✗ claude CLI         없음 → claude CLI 설치 후 Ned 재시작";
  if (v.status === "unknown") return `⚠ claude CLI         버전 확인 못 함${v.path ? ` (${v.path})` : ""}`;
  return `✓ claude CLI         ${v.path} v${v.version}`;
}
