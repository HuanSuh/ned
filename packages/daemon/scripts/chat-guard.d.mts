/** Types for chat-guard.mjs (the Ned 대화창 PreToolUse hook — imported by src/chat-guard-policy.ts). */
export interface ChatGuardPolicy {
  /** Tools that pass as they are (read-only connector tools, ToolSearch). */
  tools: string[];
  /** Read/write tools split by an `action` argument: only `allow` actions pass; a missing action counts as `default`. */
  mixed: Record<string, { allow: string[]; default?: string }>;
  /** Bash command prefixes (e.g. "gh pr view"). */
  bash: string[];
  /** Absolute folders Read / Glob / Grep may touch (real path, symlinks followed). [] = no local reads. */
  read_roots: string[];
  /** Folders refused even inside a read root (~/.ssh, ~/.ned, ~/.claude, ~/Library …). */
  deny_roots: string[];
}
export type ChatGuardDecision = { decision: "pass" } | { decision: "deny"; reason: string };
export function decide(input: unknown, policy: ChatGuardPolicy): ChatGuardDecision;
export function hookOutput(d: ChatGuardDecision): string;
export function checkPath(raw: unknown, policy: Pick<ChatGuardPolicy, "read_roots" | "deny_roots">): string | null;
export function expandHome(p: string): string;
export function realish(p: string): string;
