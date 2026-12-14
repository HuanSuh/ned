/**
 * 대화창 읽기 권한 (chat-read-perms): dontAsk + allowlist, the PreToolUse guard (scripts/chat-guard.mjs) for the mixed
 * Amplitude tools / Bash / local reads, chat.read_paths, the old+new Atlassian tool names, 시작하기 connector issues and
 * the prompt rules. No claude, no connector: the guard is a plain script fed JSON; chat turns run the NED_NO_LLM stub.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const { DEFAULT_CONFIG, normalizeChat, tooBroadReadPath, chatReadPathsError } = await import("../src/config.js");
const actions = await import("../src/actions.js");
const { NED_HOME } = await import("../src/paths.js");
const { buildClaudeArgs } = await import("../src/claude.js");
const chat = await import("../src/chat.js");
const gp = await import("../src/chat-guard-policy.js");
const guard = await import("../scripts/chat-guard.mjs");
const { listTools } = await import("../src/agenda.js");
const { draftTools } = await import("../src/drafts.js");
const sc = await import("../src/setup-check.js");
type Policy = import("../scripts/chat-guard.mjs").ChatGuardPolicy;

const AMP = (t: string) => `mcp__claude_ai_Amplitude__${t}`;
/** Every write-ish connector tool name pattern: none may be in the chat's allowlist. */
const WRITE_RE = /send|create|update|delete|trash|reply|draft|__label_|unlabel|edit|transition|addComment|addOrEdit|merge|respond|share_|request_access|executeWrite|executeDestructive|manage_|run_amp|use_amp_skill|feedback|schedule|copy_file|Write|Edit|WebFetch/i;

let tmp: string;
let root: string; // allowed read root
let outside: string; // a sibling folder outside it
let policy: Policy;

beforeAll(() => {
  console.log(`NED_HOME=${NED_HOME}`);
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ned-guard-")));
  root = path.join(tmp, "Downloads");
  outside = path.join(tmp, "private");
  fs.mkdirSync(path.join(root, "reports"), { recursive: true });
  fs.mkdirSync(path.join(root, "secret"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(root, "reports", "a.csv"), "x");
  fs.writeFileSync(path.join(outside, "key.txt"), "k");
  fs.symlinkSync(outside, path.join(root, "escape")); // a link inside the root that points outside
  fs.symlinkSync(path.join(outside, "key.txt"), path.join(root, "key-link.txt"));
  policy = { ...chat.chatGuardPolicy({ ...DEFAULT_CONFIG }), read_roots: [root], deny_roots: [path.join(root, "secret")] };
});
afterAll(() => {
  if (tmp?.startsWith(fs.realpathSync(os.tmpdir()))) fs.rmSync(tmp, { recursive: true, force: true });
});

const d = (tool_name: string, tool_input: Record<string, unknown> = {}) => guard.decide({ tool_name, tool_input }, policy).decision;

describe("chatRunOptions: dontAsk + explicit allowlist", () => {
  const cfg = { ...DEFAULT_CONFIG };
  it("dontAsk, no write tool name in the allowlist, Amplitude/Drive reads + mixed tools present, guard hook attached", () => {
    const o = chat.chatRunOptions(cfg, "S", null);
    expect(o.permissionMode).toBe("dontAsk");
    for (const t of o.allowedTools) {
      if (t.startsWith("Bash(") || t.startsWith("Read(")) continue;
      if (t.endsWith("__listJiraIssueComments")) continue; // a comment LIST read
      expect(t, t).not.toMatch(WRITE_RE);
    }
    for (const t of ["get_amplitude_context", "search_amp_entities", "get_amplitude_charts", "query_amplitude_data", "use_amp_dashboards", "use_amp_notebooks"]) expect(o.allowedTools).toContain(AMP(t));
    expect(o.allowedTools).toContain("mcp__claude_ai_Google_Drive__read_file_content");
    expect(o.allowedTools).not.toContain(AMP("check_feedback_requests"));
    expect(o.allowedTools).not.toContain("mcp__claude_ai_Google_Drive__request_access");
    expect(o.tools).not.toContain("Write");
    expect(o.tools).not.toContain("Edit");
    expect(o.tools).not.toContain("WebFetch");
    expect(o.cwd).toBe(gp.CHAT_CWD);
    const hook = (o.settingsExtra as ReturnType<typeof gp.chatGuardSettings>).hooks.PreToolUse[0];
    expect(hook.matcher).toBe("*");
    expect(hook.hooks[0].command).toContain("chat-guard.mjs");
  });

  it("argv: --settings carries the hook and never disableAllHooks (fast and full)", () => {
    for (const fastStartup of [true, false]) {
      const argv = buildClaudeArgs({ ...chat.chatRunOptions(cfg, "S", null), fastStartup });
      expect(argv.slice(argv.indexOf("--permission-mode"), argv.indexOf("--permission-mode") + 2)).toEqual(["--permission-mode", "dontAsk"]);
      const s = JSON.parse(argv[argv.indexOf("--settings") + 1]) as Record<string, unknown>;
      expect(s.disableAllHooks).toBeUndefined();
      expect(JSON.stringify(s.hooks)).toContain("chat-guard.mjs");
      expect(argv).toContain("--disable-slash-commands");
    }
  });

  it("guard off (hooks disabled in the user's settings) → no mixed tools, no local reads, no hook", () => {
    const o = chat.chatRunOptions(cfg, "S", null, false);
    expect(o.allowedTools.some((t) => t.includes("use_amp_") || t.includes("use_amplitude_"))).toBe(false);
    expect(o.allowedTools.some((t) => t.startsWith("Read(") || t === "Glob" || t === "Grep")).toBe(false);
    expect(o.tools).toEqual(["ToolSearch", "Bash"]);
    expect(o.permissionMode).toBe("plan"); // no guard → back to plan
    expect(o.settingsExtra.hooks).toBeUndefined();
    expect(o.settingsExtra.permissions.deny).toContain("mcp__claude_ai_Slack__slack_send_message"); // deny rules stay
    expect(o.allowedTools).toContain(AMP("get_amplitude_charts")); // plain reads stay
    // fast start-up without our hook: the full fast settings (disableAllHooks) + the deny rules
    const argv = buildClaudeArgs({ ...o, fastStartup: true });
    const doc = JSON.parse(argv[argv.indexOf("--settings") + 1]);
    expect(doc.disableAllHooks).toBe(true);
    expect(doc.permissions.deny.length).toBeGreaterThan(50);
  });

  it("guard on, fast start-up: our hook + deny rules, NOT disableAllHooks (it would switch our own hook off)", () => {
    const o = chat.chatRunOptions(cfg, "S", null);
    const argv = buildClaudeArgs({ ...o, fastStartup: true });
    const doc = JSON.parse(argv[argv.indexOf("--settings") + 1]);
    expect(doc.disableAllHooks).toBeUndefined();
    expect(doc.hooks.PreToolUse[0].hooks[0].command).toMatch(/ \|\| exit 2$/);
    expect(doc.enabledPlugins).toBeDefined();
  });

  it("deny rules: every connector / gh write, never a read the chat allows", () => {
    const deny = gp.chatDenyRules();
    for (const t of [
      "mcp__claude_ai_Slack__slack_send_message", "mcp__claude_ai_Slack__slack_schedule_message", "mcp__claude_ai_Slack__slack_create_canvas", "mcp__claude_ai_Slack__slack_send_message_draft",
      "mcp__claude_ai_Gmail__send_message", "mcp__claude_ai_Gmail__reply", "mcp__claude_ai_Gmail__forward", "mcp__claude_ai_Gmail__create_draft", "mcp__claude_ai_Gmail__label_thread", "mcp__claude_ai_Gmail__trash_thread", "mcp__claude_ai_Gmail__mark_thread_spam",
      "mcp__claude_ai_Google_Calendar__create_event", "mcp__claude_ai_Google_Calendar__update_event", "mcp__claude_ai_Google_Calendar__delete_event", "mcp__claude_ai_Google_Calendar__respond_to_event",
      "mcp__claude_ai_Google_Drive__create_file", "mcp__claude_ai_Google_Drive__update_file", "mcp__claude_ai_Google_Drive__copy_file", "mcp__claude_ai_Google_Drive__share_file", "mcp__claude_ai_Google_Drive__trash_file", "mcp__claude_ai_Google_Drive__request_access",
      "mcp__claude_ai_Atlassian__addCommentToJiraIssue", "mcp__claude_ai_Atlassian__transitionJiraIssue", "mcp__claude_ai_Atlassian_MCP__createJiraIssue", "mcp__claude_ai_Atlassian_MCP__editJiraIssue",
      "mcp__claude_ai_Atlassian_MCP__addOrEditJiraIssueComment", "mcp__claude_ai_Atlassian_MCP__executeWrite", "mcp__claude_ai_Atlassian_MCP__executeDestructive", "mcp__claude_ai_Atlassian_MCP__executeRead",
      AMP("manage_amp_events"), AMP("share_amp_entities"), AMP("create_group_types"), AMP("check_feedback_requests"),
      "Bash(gh pr merge:*)", "Bash(gh pr review:*)", "Bash(gh issue create:*)", "Bash(gh api:*)", "Write", "Edit", "WebFetch",
    ]) expect(deny, t).toContain(t);
    expect(deny).toContain(`Read(/${path.join(os.homedir(), ".ssh")}/**)`);
    const o = chat.chatRunOptions({ ...cfg, sources: { ...cfg.sources, jira: true, sentry: true } }, "S", null);
    for (const t of o.allowedTools) expect(deny, `allowed ${t} is also denied`).not.toContain(t);
  });

  it("chat.read_paths [] → no local read tools", () => {
    const o = chat.chatRunOptions({ ...cfg, chat: { read_paths: [] } }, "S", null);
    expect(o.tools).toEqual(["ToolSearch", "Bash"]);
    expect(o.allowedTools.some((t) => t.startsWith("Read("))).toBe(false);
  });

  it("Read rules are absolute (//path/**) for each root", () => {
    const o = chat.chatRunOptions({ ...cfg, chat: { read_paths: ["/Users/me/Downloads"] } }, "S", null);
    expect(o.allowedTools).toContain("Read(//Users/me/Downloads/**)");
  });
});

describe("guard: mixed tools (action whitelist)", () => {
  it("dashboards: get passes; create / edit / subscribe / unknown / missing action are refused", () => {
    expect(d(AMP("use_amp_dashboards"), { action: "get", dashboardIds: ["abc"] })).toBe("pass");
    for (const action of ["create", "edit", "replace_properties", "subscribe", "edit_subscription", "delete", "GET", "nope"]) expect(d(AMP("use_amp_dashboards"), { action }), action).toBe("deny");
    expect(d(AMP("use_amp_dashboards"), {})).toBe("deny"); // no default for dashboards
    expect(d(AMP("use_amp_dashboards"), { action: ["get"] })).toBe("deny");
  });
  it("experiments / flags / cohorts / metrics / notebooks: reads pass, writes refused; a missing action = the server default", () => {
    expect(d(AMP("use_amp_experiments"), {})).toBe("pass"); // default get
    expect(d(AMP("use_amp_experiments"), { action: "analyze", id: "1" })).toBe("pass");
    for (const action of ["create", "update", "start"]) expect(d(AMP("use_amp_experiments"), { action })).toBe("deny");
    expect(d(AMP("use_amp_flags"), { action: "list_deployments" })).toBe("pass");
    expect(d(AMP("use_amp_flags"), { action: "update" })).toBe("deny");
    expect(d(AMP("use_amplitude_cohorts"), {})).toBe("pass"); // default list
    for (const action of ["create", "create_from_set_ids", "sync", "export_submit", "export_download"]) expect(d(AMP("use_amplitude_cohorts"), { action })).toBe("deny");
    expect(d(AMP("use_amplitude_metrics"), { action: "get_metrics", metricIds: ["m"] })).toBe("pass");
    for (const action of ["create_metric", "update_metric", "delete_metric", "create_goal", "archive_goal", "delete_goal_alert"]) expect(d(AMP("use_amplitude_metrics"), { action })).toBe("deny");
    expect(d(AMP("use_amp_notebooks"), { action: "get", notebookIds: ["n"] })).toBe("pass");
    expect(d(AMP("use_amp_notebooks"), { action: "create" })).toBe("deny");
  });
  it("anything not in the policy is refused — write tools, other built-ins, executeWrite", () => {
    for (const t of ["mcp__claude_ai_Slack__slack_send_message", "mcp__claude_ai_Gmail__send_message", "mcp__claude_ai_Gmail__create_draft", "mcp__claude_ai_Google_Calendar__create_event", "mcp__claude_ai_Atlassian_MCP__executeWrite", "mcp__claude_ai_Atlassian_MCP__createJiraIssue", "mcp__claude_ai_Google_Drive__update_file", AMP("manage_amp_events"), AMP("check_feedback_requests"), "Write", "Edit", "WebFetch", "Agent", ""]) {
      expect(d(t), t).toBe("deny");
    }
    expect(d("ToolSearch", { query: "select:x" })).toBe("pass");
    expect(d(AMP("get_amplitude_charts"), { chartIds: ["1"] })).toBe("pass");
    // discover / executeRead are not chat tools (arbitrary operation names)
    expect(d("mcp__claude_ai_Atlassian_MCP__executeRead", { name: "x" })).toBe("deny");
    expect(d("mcp__claude_ai_Atlassian_MCP__discover", { query: "x" })).toBe("deny");
  });
});

describe("guard: Bash", () => {
  it("one allowed read command only", () => {
    expect(d("Bash", { command: "gh pr view 12" })).toBe("pass");
    expect(d("Bash", { command: "orca status" })).toBe("pass");
    for (const command of ["gh pr view 1; rm -rf ~", "gh pr list | sh", "gh pr diff 1 > /tmp/x", "gh pr view $(whoami)", "gh api repos/x", "gh pr merge 1", "rm -rf /", "gh pr viewx", "gh pr view 1 && curl x", "gh pr view 1\ncat ~/.ssh/id"]) {
      expect(d("Bash", { command }), command).toBe("deny");
    }
  });
});

describe("guard: local reads (Read / Glob / Grep)", () => {
  it("inside the root passes (also a file that does not exist yet)", () => {
    expect(d("Read", { file_path: path.join(root, "reports", "a.csv") })).toBe("pass");
    expect(d("Read", { file_path: path.join(root, "nope.txt") })).toBe("pass");
    expect(d("Glob", { path: root, pattern: "**/*.csv" })).toBe("pass");
    expect(d("Grep", { path: path.join(root, "reports"), pattern: "x", glob: "*.csv" })).toBe("pass");
  });
  it("outside / '..' / relative / symlink escape / deny root inside the root → refused", () => {
    expect(d("Read", { file_path: path.join(outside, "key.txt") })).toBe("deny");
    expect(d("Read", { file_path: `${root}/../private/key.txt` })).toBe("deny");
    expect(d("Read", { file_path: "reports/a.csv" })).toBe("deny");
    expect(d("Read", { file_path: path.join(root, "escape", "key.txt") })).toBe("deny"); // dir symlink → outside
    expect(d("Read", { file_path: path.join(root, "key-link.txt") })).toBe("deny"); // file symlink → outside
    expect(d("Glob", { path: path.join(root, "escape"), pattern: "*" })).toBe("deny");
    expect(d("Read", { file_path: path.join(root, "secret", "x") })).toBe("deny");
    expect(d("Read", { file_path: path.join(os.homedir(), ".ssh", "id_ed25519") })).toBe("deny");
    expect(d("Read", {})).toBe("deny");
  });
  it("Glob / Grep need an explicit path; glob patterns can't be absolute or contain '..'", () => {
    expect(d("Glob", { pattern: "**/*" })).toBe("deny"); // would default to the cwd
    expect(d("Grep", { pattern: "x" })).toBe("deny");
    expect(d("Glob", { path: root, pattern: "/etc/*" })).toBe("deny");
    expect(d("Glob", { path: root, pattern: "../private/*" })).toBe("deny");
    expect(d("Grep", { path: root, pattern: "x", glob: "../**" })).toBe("deny");
    expect(d("Glob", { path: root, pattern: "{reports,../private}/*" })).toBe("deny"); // brace sets
    expect(d("Glob", { path: root, pattern: "**/{a,b}.csv" })).toBe("deny");
    expect(d("Grep", { path: root, pattern: "x", glob: "*.{env,pem}" })).toBe("deny");
    expect(d("Glob", { path: root, pattern: "**/.env*" })).toBe("deny"); // hidden names in the pattern
  });
  it("hidden files / folders below the root are refused (also behind a symlink); the extended deny list", () => {
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.writeFileSync(path.join(root, ".env"), "SECRET=1");
    fs.writeFileSync(path.join(root, "reports", ".env.local"), "SECRET=1");
    fs.symlinkSync(path.join(root, ".env"), path.join(root, "env-link.txt"));
    expect(d("Read", { file_path: path.join(root, ".env") })).toBe("deny");
    expect(d("Read", { file_path: path.join(root, "reports", ".env.local") })).toBe("deny");
    expect(d("Read", { file_path: path.join(root, ".git", "config") })).toBe("deny");
    expect(d("Glob", { path: path.join(root, ".git"), pattern: "*" })).toBe("deny");
    expect(d("Read", { file_path: path.join(root, "env-link.txt") })).toBe("deny"); // the real path is a dotfile
    expect(d("Read", { file_path: path.join(root, "reports", "a.csv") })).toBe("pass");
    const deny = gp.chatDenyRoots("/Users/me");
    for (const n of [".zsh_history", ".bash_history", ".npmrc", ".git-credentials", ".gitconfig", ".pypirc", ".password-store", ".gnupg", ".env"]) expect(deny).toContain(`/Users/me/${n}`);
  });
  it.runIf(process.platform === "darwin")("deny roots match case-insensitively on macOS (~/.SSH is ~/.ssh)", () => {
    const p = { ...policy, deny_roots: [path.join(root, "secret")] };
    expect(guard.decide({ tool_name: "Read", tool_input: { file_path: path.join(root, "SECRET", "x") } }, p).decision).toBe("deny");
    expect(guard.decide({ tool_name: "Read", tool_input: { file_path: path.join(root, "Secret") } }, p).decision).toBe("deny");
    const q = { ...policy, read_roots: [root.toUpperCase()] }; // a root written in another case still matches
    expect(guard.decide({ tool_name: "Read", tool_input: { file_path: path.join(root, "reports", "a.csv") } }, q).decision).toBe("pass");
  });
  it("no read roots → every local read refused", () => {
    const p = { ...policy, read_roots: [] };
    expect(guard.decide({ tool_name: "Read", tool_input: { file_path: path.join(root, "reports", "a.csv") } }, p).decision).toBe("deny");
  });
  it("the default deny roots cover keys, Ned, Claude and ~/Library", () => {
    const deny = gp.chatDenyRoots("/Users/me");
    for (const p of ["/Users/me/.ssh", "/Users/me/.ned", "/Users/me/.claude", "/Users/me/Library"]) expect(deny).toContain(p);
  });
});

describe("guard script as a hook process", () => {
  const run = (input: unknown, policyFile: string) => spawnSync(process.execPath, [gp.CHAT_GUARD_SCRIPT, policyFile], { input: JSON.stringify(input), encoding: "utf8" });
  it("deny → permissionDecision JSON on stdout (exit 0); pass → no output; broken policy → exit 2 (blocks)", () => {
    const file = path.join(tmp, "policy.json");
    fs.writeFileSync(file, JSON.stringify(policy));
    const no = run({ hook_event_name: "PreToolUse", tool_name: AMP("use_amp_dashboards"), tool_input: { action: "create" } }, file);
    expect(no.status).toBe(0);
    const out = JSON.parse(no.stdout) as { hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string } };
    expect(out.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toMatch(/^Ned 대화창:/);
    const ok = run({ tool_name: AMP("use_amp_dashboards"), tool_input: { action: "get" } }, file);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toBe("");
    const broken = run({ tool_name: "Read" }, path.join(tmp, "missing.json"));
    expect(broken.status).toBe(2);
  });
  // The hook command as Claude Code runs it (through a shell): any failure must end in exit 2 — the only code that blocks.
  const sh = (command: string) => spawnSync("/bin/sh", ["-c", command], { input: JSON.stringify({ tool_name: AMP("use_amp_flags"), tool_input: { action: "update" } }), encoding: "utf8" });
  it("guardCommand: a missing node, a missing script or a missing policy → exit 2 (not 127 / 1, which Claude Code lets through)", () => {
    const file = path.join(tmp, "policy-cmd.json");
    fs.writeFileSync(file, JSON.stringify(policy));
    const good = sh(gp.guardCommand(file));
    expect(good.status).toBe(0);
    expect(good.stdout).toContain('"permissionDecision":"deny"');
    expect(sh(gp.guardCommand(file, path.join(tmp, "no-such-node"))).status).toBe(2);
    expect(sh(gp.guardCommand(file, process.execPath, path.join(tmp, "no-such-script.mjs"))).status).toBe(2);
    expect(sh(gp.guardCommand(path.join(tmp, "no-such-policy.json"))).status).toBe(2);
    const bad = path.join(tmp, "broken.mjs");
    fs.writeFileSync(bad, "import './nope.mjs';\n");
    expect(sh(gp.guardCommand(file, process.execPath, bad)).status).toBe(2); // import error (exit 1) → 2
    expect(gp.guardCommand(file)).toMatch(/ \|\| exit 2$/);
  });
  it("the script blocks on its own before the hook timeout (stdin never closes)", async () => {
    const file = path.join(tmp, "policy-hang.json");
    fs.writeFileSync(file, JSON.stringify(policy));
    const t0 = Date.now();
    const child = spawn("/bin/sh", ["-c", gp.guardCommand(file)], { stdio: ["pipe", "ignore", "ignore"] }); // stdin left open
    const code = await new Promise<number | null>((res) => {
      const kill = setTimeout(() => child.kill("SIGKILL"), 9_000);
      child.on("exit", (c) => { clearTimeout(kill); res(c); });
    });
    expect(code).toBe(2);
    expect(Date.now() - t0).toBeLessThan(8_000);
    const hook = gp.chatGuardSettings(true, file).hooks!.PreToolUse[0].hooks[0];
    expect(hook.timeout).toBeGreaterThan(4);
  }, 15_000);
});

describe("policy plumbing", () => {
  it("guardUsable: disableAllHooks / allowManagedHooksOnly in a settings file → false", () => {
    const a = path.join(tmp, "s1.json"), b = path.join(tmp, "s2.json"), c = path.join(tmp, "s3.json");
    fs.writeFileSync(a, JSON.stringify({ model: "x" }));
    fs.writeFileSync(b, JSON.stringify({ disableAllHooks: true }));
    fs.writeFileSync(c, JSON.stringify({ allowManagedHooksOnly: true }));
    expect(gp.guardUsable([a, path.join(tmp, "missing.json")])).toBe(true);
    expect(gp.guardUsable([a, b])).toBe(false);
    expect(gp.guardUsable([c])).toBe(false);
  });
  it("writeChatGuardPolicy writes the policy file and the empty chat cwd", () => {
    const file = path.join(NED_HOME, "chat-guard.json");
    expect(gp.writeChatGuardPolicy(policy, file)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).read_roots).toEqual([root]);
    expect(fs.statSync(gp.CHAT_CWD).isDirectory()).toBe(true);
  });
  it("chatReadRoots: defaults, ~ expansion, archive vault when on, '/' and relative dropped", () => {
    expect(gp.chatReadRoots({ chat: DEFAULT_CONFIG.chat, archive: DEFAULT_CONFIG.archive }, "/Users/me")).toEqual(["/Users/me/Downloads", "/Users/me/Documents"]);
    expect(gp.chatReadRoots({ chat: { read_paths: ["/", "rel/x", "~/a"] }, archive: { ...DEFAULT_CONFIG.archive, enabled: true, vault: "/Users/me/vault" } }, "/Users/me")).toEqual(["/Users/me/a", "/Users/me/vault"]);
  });
  it("normalizeChat: keeps absolute / ~ paths, drops junk, absent → base", () => {
    expect(normalizeChat({ read_paths: ["~/Downloads", "/Users/me/x/", "rel", "/", 3, "~/Downloads", ""] })).toEqual({ read_paths: ["~/Downloads", "/Users/me/x"] });
    expect(normalizeChat(undefined)).toEqual(DEFAULT_CONFIG.chat);
    expect(normalizeChat({ read_paths: [] })).toEqual({ read_paths: [] });
  });
  it("too-broad roots: ~, /, the home folder or its parents are refused (PUT /api/config 400) and dropped", () => {
    const home = os.homedir();
    for (const p of ["~", "/", home, path.dirname(home), `${home}/`]) expect(tooBroadReadPath(p), p).not.toBeNull();
    for (const p of ["~/Documents", path.join(home, "Downloads"), "/Volumes/data"]) expect(tooBroadReadPath(p), p).toBeNull();
    expect(chatReadPathsError({ read_paths: ["~/Downloads", "~"] })).toMatch(/홈 폴더/);
    expect(chatReadPathsError({ read_paths: ["~/Downloads"] })).toBeNull();
    expect(normalizeChat({ read_paths: ["~", "~/Documents", home, "/"] })).toEqual({ read_paths: ["~/Documents"] });
    expect(gp.chatReadRoots({ chat: { read_paths: ["~", home, "~/Documents"] }, archive: DEFAULT_CONFIG.archive })).toEqual([path.join(home, "Documents")]);
  });
});

describe("Atlassian: old and new server names (reads only)", () => {
  it("chat, agenda (phase-1 list) and drafts allow both names; never executeWrite / executeDestructive", () => {
    const tools = chat.chatTools({ sources: { ...DEFAULT_CONFIG.sources, jira: true } });
    for (const n of ["searchJiraIssuesUsingJql", "getJiraIssue"]) {
      expect(tools).toContain(`mcp__claude_ai_Atlassian__${n}`);
      expect(tools).toContain(`mcp__claude_ai_Atlassian_MCP__${n}`);
    }
    expect(tools).toContain("mcp__claude_ai_Atlassian_MCP__searchConfluence");
    const atl = tools.filter((t) => t.startsWith("mcp__claude_ai_Atlassian"));
    for (const t of atl) expect(t, t).not.toMatch(/__(create|edit|update|transition|addOrEdit|addComment|addWorklog|executeWrite|executeDestructive|executeRead|discover)/);
    expect(listTools(["jira"])).toEqual(expect.arrayContaining(["mcp__claude_ai_Atlassian__searchJiraIssuesUsingJql", "mcp__claude_ai_Atlassian_MCP__searchJiraIssuesUsingJql"]));
    expect(draftTools("jira")).toEqual(expect.arrayContaining(["mcp__claude_ai_Atlassian_MCP__getJiraIssue", "mcp__claude_ai_Atlassian_MCP__atlassianUserInfo"]));
  });
  it("Jira write actions (확인 카드 실행) take either server's one tool — dontAsk, never discover / execute*", () => {
    const req = (mode: string, extra: Record<string, unknown> = {}) => ({ source: "jira", mode, text: "hi", ref: { url: "https://acme.atlassian.net/browse/ABC-1", ...extra } });
    const cases: [string, Record<string, unknown>, string[]][] = [
      ["comment", {}, ["mcp__claude_ai_Atlassian__addCommentToJiraIssue", "mcp__claude_ai_Atlassian_MCP__addOrEditJiraIssueComment"]],
      ["transitions", {}, ["mcp__claude_ai_Atlassian__getTransitionsForJiraIssue", "mcp__claude_ai_Atlassian_MCP__getJiraIssue"]],
      ["transition", { transition_id: "31" }, ["mcp__claude_ai_Atlassian__transitionJiraIssue", "mcp__claude_ai_Atlassian_MCP__transitionJiraIssue"]],
    ];
    for (const [mode, extra, tools] of cases) {
      const b = actions.buildWave2Action(req(mode, extra) as never, {});
      if (typeof b === "string") throw new Error(b);
      const o = b.opts!(DEFAULT_CONFIG);
      expect(o.permissionMode).toBe("dontAsk");
      expect(o.tools).toEqual(["ToolSearch"]);
      expect(o.allowedTools).toEqual(["ToolSearch", ...tools]);
      expect(o.allowedTools!.join(" ")).not.toMatch(/execute|discover/);
      for (const t of tools) expect(b.prompt).toContain(t);
    }
    const c = actions.buildWave2Action(req("comment") as never, {});
    expect(typeof c !== "string" && c.prompt).toMatch(/commentId 는 절대 넣지 않는다/);
  });
});

describe("시작하기: Atlassian old + new server on one row", () => {
  it("the row takes the best status of the matching servers; a second failing one still shows under connectors", async () => {
    const servers = [{ name: "claude.ai Atlassian", status: "failed" }, { name: "claude.ai Atlassian MCP", status: "connected" }];
    expect(sc.serverStatus(servers, "claude.ai Atlassian").status).toBe("connected");
    expect(sc.pickServer(servers, "claude.ai Atlassian")?.name).toBe("claude.ai Atlassian MCP");
    const deps = {
      probeMcp: async () => [...servers, { name: "claude.ai Slack", status: "connected" }],
      claudeCli: async () => ({ status: "ok" as const, path: "/x", version: "9", min: "2" }),
      ghAuth: async () => true,
      identities: async () => '"Ned Local Signing"',
      sleep: async () => {},
    };
    const cfg = { ...DEFAULT_CONFIG, sources: { ...DEFAULT_CONFIG.sources, gmail: false, calendar: false, jira: true, sentry: false }, dashboard: { ...DEFAULT_CONFIG.dashboard, slack_team_id: "T0ABC1234" } };
    const r = await sc.runSetupCheck(cfg, deps);
    expect(r.sources.find((s) => s.key === "jira")?.status).toBe("connected");
    expect(r.connectors.map((c) => c.name)).toEqual(["claude.ai Atlassian"]); // once, not duplicated
    const both = await sc.runSetupCheck(cfg, { ...deps, probeMcp: async () => [{ name: "claude.ai Atlassian", status: "failed" }, { name: "claude.ai Slack", status: "connected" }] });
    expect(both.sources.find((s) => s.key === "jira")?.status).toBe("error");
    expect(both.connectors).toEqual([]); // shown on the row only
  });
});

describe("시작하기: other MCP connectors that failed", () => {
  it("connectorIssues lists failed / needs-auth servers that are not source rows, with a fix", () => {
    const servers = [
      { name: "claude.ai Slack", status: "failed" }, // shown as a source row already
      { name: "claude.ai Amplitude", status: "needs-auth" },
      { name: "claude.ai Google Drive", status: "connected" },
      { name: "claude.ai Figma", status: "pending" },
      { name: "databricks", status: "failed" },
    ];
    const r = sc.connectorIssues(servers, sc.SETUP_SOURCES.filter((s) => s.server).map((s) => s.server!));
    expect(r.map((c) => c.name)).toEqual(["claude.ai Amplitude", "databricks"]);
    expect(r[0].fix.url).toBe(sc.CONNECTORS_URL);
    expect(r[1].fix.command).toBe("claude mcp list");
  });
  it("runSetupCheck reuses the one probe (no extra call) and reports them without touching `complete`", async () => {
    let probes = 0;
    const deps = {
      probeMcp: async () => { probes++; return [{ name: "claude.ai Slack", status: "connected" }, { name: "claude.ai Amplitude", status: "failed" }]; },
      claudeCli: async () => ({ status: "ok" as const, path: "/x", version: "9", min: "2" }),
      ghAuth: async () => true,
      identities: async () => '"Ned Local Signing"',
      sleep: async () => {},
    };
    const cfg = { ...DEFAULT_CONFIG, sources: { ...DEFAULT_CONFIG.sources, gmail: false, calendar: false, jira: false, sentry: false }, dashboard: { ...DEFAULT_CONFIG.dashboard, slack_team_id: "T0ABC1234" } };
    const r = await sc.runSetupCheck(cfg, deps);
    expect(r.connectors.map((c) => c.name)).toEqual(["claude.ai Amplitude"]);
    expect(probes).toBeLessThanOrEqual(2); // fast probe (+ the existing full-args fallback only when no claude.ai server)
    expect(r.complete).toBe(true);
    expect(sc.formatSetupCheck(r)).toContain("claude.ai Amplitude");
  });
});

describe("prompt rules", () => {
  it("거부 안내 표준 문구, 외부 자동 응답 금지, 로컬 읽기 범위, Amplitude 읽기 action", () => {
    const s = chat.buildChatSystemPrompt({ ...DEFAULT_CONFIG, chat: { read_paths: ["/Users/me/Downloads"] } }, "ctx", new Date(), null);
    expect(s).toContain("브라우저로 열어 내용을 여기 붙여 넣거나, 작성자에게 공유를 요청해 줘");
    expect(s).toContain("외부로 보내는 자동 응답은 시도하지 않는다");
    expect(s).toContain("`/Users/me/Downloads`");
    expect(s).toContain("chat.read_paths");
    expect(s).not.toMatch(/\{\{[A-Z_]+\}\}/);
    const off = chat.buildChatSystemPrompt({ ...DEFAULT_CONFIG }, "ctx", new Date(), null, false);
    expect(off).toContain("로컬 파일 읽기는 꺼져 있다");
  });
  it("세션 넘기기: off → where to switch it on; on → session_create proposal", () => {
    const off = chat.sessionRule(DEFAULT_CONFIG);
    expect(off).toContain("actions.chat_session_create");
    expect(off).toContain("actions.chat_write");
    const on = chat.sessionRule({ actions: { ...DEFAULT_CONFIG.actions, chat_write: true, chat_session_create: true } });
    expect(on).toContain("`session_create`");
  });
});

describe("guard trip (the hook did not run): a mixed-tool write in the stream stops the turn", () => {
  it("guardTrip: write action → reason; read action / other tools → null", () => {
    const p = chat.chatGuardPolicy(DEFAULT_CONFIG);
    expect(chat.guardTrip(AMP("use_amp_dashboards"), { action: "create" }, p)).toMatch(/Ned 대화창/);
    expect(chat.guardTrip(AMP("use_amp_dashboards"), { action: "get" }, p)).toBeNull();
    expect(chat.guardTrip("Read", { file_path: "/etc/passwd" }, p)).toBeNull(); // left to the hook
  });
  it("a stub turn with such a tool_use ends in an error, not an answer", async () => {
    const evFile = path.join(NED_HOME, "trip-events.json");
    fs.writeFileSync(evFile, JSON.stringify([{ type: "assistant", message: { content: [{ type: "tool_use", name: AMP("use_amp_dashboards"), input: { action: "create", name: "샘플 대시보드" } }] } }]));
    process.env.NED_NO_LLM_CHAT_EVENTS = evFile;
    process.env.NED_NO_LLM_CHAT = "만들었어";
    try {
      const prep = chat.prepareChatTurn({ ...DEFAULT_CONFIG }, { text: "샘플 대시보드 만들어 줘" });
      expect(prep.ok).toBe(true);
      const evs: [string, Record<string, unknown>][] = [];
      await chat.runChatTurn(prep as Extract<typeof prep, { ok: true }>, (e, data) => evs.push([e, data]));
      const last = evs[evs.length - 1];
      expect(last[0]).toBe("error");
      expect(String(last[1].error)).toContain("대화창 가드");
    } finally {
      delete process.env.NED_NO_LLM_CHAT_EVENTS;
      delete process.env.NED_NO_LLM_CHAT;
    }
  });
});
