#!/usr/bin/env node
/**
 * Ned 대화창(Ned Net) PreToolUse 가드 — `claude -p` 가 도구를 부르기 직전에 실행된다(chat.ts chatRunOptions →
 * `--settings` 의 hooks.PreToolUse). 결정은 결정적(whitelist)이다: 정책 파일에 없는 도구·action·경로는 전부 거부.
 *
 *   node chat-guard.mjs <policy.json>   (stdin: 훅 입력 JSON {tool_name, tool_input, …})
 *
 * - 정책의 `tools` (읽기 전용 커넥터 도구·ToolSearch) → 통과(판단은 claude 의 --allowedTools 에 맡김).
 * - `mixed` (action 인자로 읽기·쓰기가 갈리는 도구, 예: Amplitude use_amp_dashboards) → action 이 allow 목록에 있을 때만
 *   통과. action 이 없으면 정책의 default(그 도구의 서버 기본값)로 본다. default 도 없으면 거부. 모르는 action = 거부.
 * - Bash → 정책 `bash` 접두사로 시작하고 셸 메타문자(; & | $ ` < > ( ) 줄바꿈 \)가 없을 때만.
 * - Read / Glob / Grep → 경로가 `read_roots` 안(심볼릭 링크를 따라간 실제 경로 기준)이고 `deny_roots` 밖일 때만.
 *   `..` 세그먼트, 상대 경로, 경로 없는 Glob/Grep(=작업 폴더), 절대 경로·`..` 가 든 glob 패턴은 거부.
 * - 그 밖의 모든 도구 → 거부.
 *
 * 거부: stdout 에 hookSpecificOutput.permissionDecision "deny" (exit 0). 이 스크립트 자체가 실패하면 exit 2(차단).
 * Claude Code 는 exit 2 만 차단하고 그 밖의 비0·시간 초과는 통과시키므로: 훅 명령은 `… || exit 2` 로 감싸고(node·스크립트가
 * 없어 127/1 로 끝나도 차단, chat-guard-policy.ts guardCommand), 이 스크립트는 4초 안에 못 끝내면 스스로 exit 2.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SHELL_META = /[;&|$`<>()\n\r\\]/;

/** "~" / "~/x" → home; else unchanged. */
export function expandHome(p) {
  if (p === "~") return os.homedir();
  if (typeof p === "string" && p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** Real path of `p` (absolute): the deepest existing ancestor resolved through symlinks + the not-yet-existing rest. */
export function realish(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.join(cur, ...rest.reverse());
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** macOS / Windows file systems are case-insensitive by default: compare paths folded there (~/.SSH is ~/.ssh). */
const FOLD = process.platform === "darwin" || process.platform === "win32";
const fold = (p) => (FOLD ? p.toLowerCase() : p);
const inside = (p, root) => {
  const a = fold(p), r = fold(root);
  return a === r || a.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
};
const hasDotDot = (p) => String(p).split(/[\\/]+/).includes("..");
/** A hidden segment (".x") in `p` below `root` — dotfiles / dot-folders (.env, .git, .ssh …) are refused by default. */
const hiddenBelow = (p, root) => path.relative(fold(root), fold(p)).split(path.sep).some((s) => s.startsWith(".") && s !== "." && s !== "");

/** One path argument against the policy → null (ok) or the reason to refuse. */
export function checkPath(raw, policy) {
  if (typeof raw !== "string" || !raw.trim()) return "경로가 없어";
  const p = expandHome(raw.trim());
  if (!path.isAbsolute(p)) return `절대 경로만 돼 (${raw})`;
  if (hasDotDot(p)) return `'..' 가 든 경로는 안 돼 (${raw})`;
  const real = realish(p);
  const rootsRaw = (policy.read_roots ?? []).map((r) => path.resolve(expandHome(r)));
  const root = rootsRaw.map((r) => realish(r)).find((r) => inside(real, r));
  if (!root) return `허용된 로컬 폴더 밖이야 (${raw}) — 설정 → Claude → 대화창 로컬 읽기 폴더(chat.read_paths)`;
  const deny = (policy.deny_roots ?? []).map((r) => realish(expandHome(r)));
  if (deny.some((r) => inside(real, r))) return `읽을 수 없는 폴더야 (${raw})`;
  // Hidden names below the root — on the resolved path and on the path as written (a symlink may hide a dot-name).
  const rawRoot = rootsRaw.find((r) => inside(path.resolve(p), r));
  if (hiddenBelow(real, root) || (rawRoot && hiddenBelow(path.resolve(p), rawRoot))) return `숨김 파일·폴더(.으로 시작)는 못 읽어 (${raw})`;
  return null;
}

/** glob arguments: no absolute / ~ / '..' / brace sets (`{a,..}` can expand to anything) / hidden segments. */
const badPattern = (g) =>
  typeof g === "string" && (path.isAbsolute(g) || g.startsWith("~") || hasDotDot(g) || /[{}]/.test(g) || g.split(/[\\/]+/).some((s) => s.startsWith(".") && s !== "." && s !== ".."));

/**
 * The decision for one PreToolUse input: { decision: "pass" } or { decision: "deny", reason }.
 * Pure apart from realpath lookups (exported for tests).
 */
export function decide(input, policy) {
  const name = input && typeof input.tool_name === "string" ? input.tool_name : "";
  const args = input && input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {};
  const deny = (reason) => ({ decision: "deny", reason: `Ned 대화창: ${reason}` });
  if (!name) return deny("도구 이름이 없어");

  if ((policy.tools ?? []).includes(name)) return { decision: "pass" };

  const mixed = (policy.mixed ?? {})[name];
  if (mixed) {
    const a = args.action === undefined || args.action === null ? mixed.default : args.action;
    if (typeof a !== "string" || !(mixed.allow ?? []).includes(a)) return deny(`${name} 의 action "${a ?? "(없음)"}" 은 대화창에서 못 해 — 읽기(${(mixed.allow ?? []).join(", ")})만 돼. 바꾸는 일은 Amplitude 화면에서 직접 해 줘.`);
    return { decision: "pass" };
  }

  if (name === "Bash") {
    const cmd = typeof args.command === "string" ? args.command.trim() : "";
    if (!cmd || SHELL_META.test(cmd)) return deny("Bash 는 단일 읽기 명령만 돼 (파이프·리다이렉트·연결 금지)");
    const ok = (policy.bash ?? []).some((pre) => cmd === pre || cmd.startsWith(pre + " "));
    return ok ? { decision: "pass" } : deny(`허용 안 된 명령이야 (${cmd.slice(0, 60)})`);
  }

  if (name === "Read" || name === "Glob" || name === "Grep") {
    if (!(policy.read_roots ?? []).length) return deny("로컬 파일 읽기가 꺼져 있어 (chat.read_paths 가 비어 있음)");
    const target = name === "Read" ? args.file_path : args.path;
    if (name !== "Read" && (target === undefined || target === null || target === "")) return deny(`${name} 는 path 를 허용 폴더 안의 절대 경로로 지정해야 해`);
    const why = checkPath(target, policy);
    if (why) return deny(why);
    if (name === "Glob" && badPattern(args.pattern)) return deny("glob 패턴엔 절대 경로·'..'·{ }·숨김 이름을 못 써");
    if (name === "Grep" && badPattern(args.glob)) return deny("glob 인자엔 절대 경로·'..'·{ }·숨김 이름을 못 써");
    return { decision: "pass" };
  }

  return deny(`${name} 는 대화창에서 못 쓰는 도구야`);
}

/** The hook's stdout for a decision ("" for pass). */
export function hookOutput(d) {
  if (d.decision !== "deny") return "";
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: d.reason } });
}

async function main() {
  const policyPath = process.argv[2];
  const policy = JSON.parse(fs.readFileSync(policyPath, "utf8"));
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  const out = hookOutput(decide(JSON.parse(raw), policy));
  if (out) process.stdout.write(out + "\n");
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === self) {
  // Claude Code lets a hook that times out through (only exit 2 blocks): give up well before the hook timeout, blocking.
  setTimeout(() => {
    process.stderr.write("Ned 대화창 가드 시간 초과 — 도구 호출을 막았어\n");
    process.exit(2);
  }, 4000).unref();
  main().catch((e) => {
    // Fail closed: exit 2 blocks the tool call; the reason goes to stderr (shown to the model).
    process.stderr.write(`Ned 대화창 가드 오류 — 도구 호출을 막았어: ${String(e && e.message ? e.message : e)}\n`);
    process.exit(2);
  });
}
