/* claude CLI too old (daemon: src/claude-cli.ts). GET /api/state `claude_cli` is non-null only while the daemon has it
 * marked outdated (an "unknown option" answer, or `claude --version` below the minimum); it clears itself after the
 * next run that works. Pure, no DOM (test/claude-cli.test.ts). */

/** "/Users/me/.npm-global/bin/claude v1.0.83" — path + version when known. */
const where = (v) => `${v.path || "claude"}${v.version ? ` v${v.version}` : ""}`;

/** Home one-liner, or "" when the CLI is fine. */
export function claudeCliLine(state) {
  const v = state?.claude_cli;
  if (!v || v.status !== "outdated") return "";
  return `⚠ claude CLI 가 너무 오래됨 — ${where(v)}, 필요 ≥ ${v.min} · 수집·점검이 멈춰 있어. 옛 설치를 지우거나 Ned 재시작 (시작하기)`;
}

/** 시작하기 row label + chip class for a ClaudeCliView ({status, path, version, min, reason, fix}). */
export function claudeCliRow(v) {
  if (!v) return null;
  if (v.status === "outdated") return { cls: "r", chip: "너무 오래됨", text: `${where(v)} — ${v.reason || "옛 버전"}, 필요 ≥ ${v.min}`, fix: v.fix || "" };
  if (v.status === "missing") return { cls: "r", chip: "없음", text: "claude CLI 를 찾지 못함", fix: v.fix || "claude CLI 설치 후 Ned 를 다시 시작" };
  if (v.status === "unknown") return { cls: "", chip: "확인 못 함", text: v.path ? `${v.path} — 버전을 읽지 못함` : "버전 확인 안 함", fix: "" };
  return { cls: "g", chip: "정상", text: where(v), fix: "" };
}
