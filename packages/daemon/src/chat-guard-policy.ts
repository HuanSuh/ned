/**
 * 대화창 가드의 정책·설치 (scripts/chat-guard.mjs 가 실제 판단). chat.ts 가 턴마다:
 *  1. chatGuardPolicy() 로 정책을 만들고 $NED_HOME/chat-guard.json 에 쓴 뒤(writeChatGuardPolicy),
 *  2. chatGuardSettings() 의 hooks.PreToolUse 를 `claude -p --settings` 로 붙인다.
 * 사용자의 Claude 설정이 훅을 끄면(disableAllHooks / allowManagedHooksOnly) 가드가 안 돌므로 guardUsable() = false →
 * chat.ts 는 혼합 도구와 로컬 읽기를 아예 빼고 돈다(fail closed).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatGuardPolicy } from "../scripts/chat-guard.mjs";
import { tooBroadReadPath, type NedConfig } from "./config.js";
import { CHAT_DENY_RULES } from "./connector-tools.js";
import { NED_HOME } from "./paths.js";

export type { ChatGuardPolicy } from "../scripts/chat-guard.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
/** packages/daemon/scripts/chat-guard.mjs — the same relative path from src/ and dist/. */
export const CHAT_GUARD_SCRIPT = path.resolve(here, "../scripts/chat-guard.mjs");
export const CHAT_GUARD_POLICY_PATH = path.join(NED_HOME, "chat-guard.json");
/** The chat's `claude -p` working folder: empty, so the CLI's "reads in the cwd are free" rule opens nothing. */
export const CHAT_CWD = path.join(NED_HOME, "chat-cwd");

/** chat.read_paths 기본값 (설정에서 바꿀 수 있음). archive.vault 는 켜져 있으면 런타임에 더한다(chatReadRoots). */
export const DEFAULT_CHAT_READ_PATHS = ["~/Downloads", "~/Documents"];

/** Folders refused even when a read root contains them (a root of "~" must not open keys / Ned's own state / Claude's settings). */
export function chatDenyRoots(home = os.homedir()): string[] {
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const names = [
    ".ssh", ".gnupg", ".aws", ".kube", ".docker", ".config", ".netrc", "Library", ".ned", ".claude", ".claude.json",
    ".zsh_history", ".bash_history", ".zhistory", ".python_history", ".node_repl_history", ".npmrc", ".yarnrc", ".git-credentials", ".gitconfig",
    ".pypirc", ".password-store", ".env", ".azure", ".terraform.d", ".vault-token", ".pgpass", ".my.cnf",
  ];
  return [...new Set([...names.map((n) => path.join(home, n)), NED_HOME, claudeDir])];
}

const expand = (p: string, home = os.homedir()) => (p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p);
export { tooBroadReadPath };

/** chat.read_paths (+ the archive vault when on) → absolute roots. Too-broad and relative entries are dropped. */
export function chatReadRoots(cfg: Pick<NedConfig, "chat" | "archive">, home = os.homedir()): string[] {
  const list = [...(cfg.chat?.read_paths ?? DEFAULT_CHAT_READ_PATHS)];
  if (cfg.archive?.enabled && cfg.archive.vault) list.push(cfg.archive.vault);
  const out = list
    .map((p) => String(p).trim())
    .filter((p) => p && !tooBroadReadPath(p, home))
    .map((p) => path.resolve(expand(p, home)));
  return [...new Set(out)];
}

/** `Read(//abs/**)` permission rules for the roots (absolute paths take a leading `//` in Claude Code rules). */
export const readRules = (roots: string[]) => roots.map((r) => `Read(/${r}/**)`);

/**
 * `permissions.deny` for every chat turn: the connector / gh write rules (connector-tools.ts CHAT_DENY_RULES) and
 * `Read(//<deny root>/**)`. Deny beats every allow (the user's settings included) and holds even if the hook fails.
 */
export function chatDenyRules(home = os.homedir()): string[] {
  return [...CHAT_DENY_RULES, ...chatDenyRoots(home).flatMap((r) => [`Read(/${r})`, `Read(/${r}/**)`])];
}

/** Settings files that can switch every hook off (user + managed; the chat cwd has no project settings). */
function settingsFiles(): string[] {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  return [path.join(dir, "settings.json"), path.join(dir, "settings.local.json"), "/Library/Application Support/ClaudeCode/managed-settings.json"];
}

/**
 * Can a hook in our `--settings` run? Not when a settings file sets `disableAllHooks: true` or `allowManagedHooksOnly: true`.
 * `files` is for tests. Unreadable / missing files say nothing.
 */
export function guardUsable(files: string[] = settingsFiles()): boolean {
  for (const f of files) {
    try {
      const j = JSON.parse(fs.readFileSync(f, "utf8")) as { disableAllHooks?: unknown; allowManagedHooksOnly?: unknown };
      if (j.disableAllHooks === true || j.allowManagedHooksOnly === true) return false;
    } catch {
      /* missing / unreadable */
    }
  }
  return true;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The hook command (node = the daemon's own runtime). Claude Code blocks a tool only on exit 2 — any other failure
 * (node gone → 127, a broken script → 1) would let the call through, so every non-zero exit becomes 2.
 * `node`/`script` are for tests.
 */
export function guardCommand(policyPath = CHAT_GUARD_POLICY_PATH, node = process.execPath, script = CHAT_GUARD_SCRIPT): string {
  return `${shq(node)} ${shq(script)} ${shq(policyPath)} || exit 2`;
}

export type ChatSettingsExtra = {
  permissions: { deny: string[] };
  hooks?: { PreToolUse: { matcher: string; hooks: { type: "command"; command: string; timeout: number }[] }[] };
};

/**
 * The chat's `--settings` fragment: always the deny rules; with `guard`, one PreToolUse hook on every tool
 * (timeout 10s — the script gives up with exit 2 after 4s on its own).
 */
export function chatGuardSettings(guard = true, policyPath = CHAT_GUARD_POLICY_PATH): ChatSettingsExtra {
  const permissions = { deny: chatDenyRules() };
  if (!guard) return { permissions };
  return { permissions, hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: guardCommand(policyPath), timeout: 10 }] }] } };
}

/** Write the policy (only when it changed) and make the empty chat cwd. Returns false if it could not be written. */
export function writeChatGuardPolicy(policy: ChatGuardPolicy, file = CHAT_GUARD_POLICY_PATH): boolean {
  const body = JSON.stringify(policy, null, 2) + "\n";
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.mkdirSync(CHAT_CWD, { recursive: true });
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== body) {
      const tmp = `${file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, body);
      fs.renameSync(tmp, file);
    }
    return true;
  } catch {
    return false;
  }
}
