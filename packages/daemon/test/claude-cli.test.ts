/**
 * claude CLI too old (src/claude-cli.ts): an "unknown option '--tools'" answer marks it outdated, GET /api/state and
 * GET /api/setup show it, later runs in the same window are skipped, and a working run clears it. A fake `claude`
 * shell script stands in (NED_CLAUDE_BIN) — the real CLI never runs.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const captured: { fetch?: (req: Request) => Response | Promise<Response> } = {};
vi.mock("@hono/node-server", () => ({
  serve: (opts: { fetch: (req: Request) => Response | Promise<Response> }) => {
    captured.fetch = opts.fetch;
    return { close() {} };
  },
}));

const { startServer } = await import("../src/server.js");
const { loadConfig } = await import("../src/config.js");
const cli = await import("../src/claude-cli.js");
const { runClaude, claudeRunning } = await import("../src/claude.js");
const sc = await import("../src/setup-check.js");
const { claudeCliLine, claudeCliRow } = await import("../public/app/features/claudecli.js");

startServer(() => loadConfig());
const request = (p: string) => Promise.resolve(captured.fetch!(new Request(`http://ned.test${p}`)));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ned-claude-cli-"));
const bin = path.join(dir, "claude");
const calls = path.join(dir, "calls");
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Old CLI: knows --version, rejects --tools like commander does. New CLI: prints a stream-json session. */
function stub(kind: "old" | "new", version: string): void {
  const run = kind === "old"
    ? `echo "error: unknown option '--tools'" >&2; exit 1`
    : `echo '{"type":"system","subtype":"init","session_id":"s1","mcp_servers":[]}'; echo '{"type":"result","result":"ok","total_cost_usd":0,"num_turns":1,"session_id":"s1"}'`;
  fs.writeFileSync(bin, `#!/bin/sh\n# ${kind} ${version}\nif [ "$1" = "--version" ]; then echo "${version} (Claude Code)"; exit 0; fi\necho x >> "${calls}"\ncat >/dev/null\n${run}\n`);
  fs.chmodSync(bin, 0o755);
}
const spawned = () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").split("\n").filter(Boolean).length : 0);
const OPTS = { allowedTools: [], maxTurns: 1, tools: ["ToolSearch"], isolated: true };

beforeEach(() => {
  cli.resetClaudeCli();
  sc.setSetupDeps(null);
  fs.rmSync(calls, { force: true });
  process.env.NED_CLAUDE_BIN = bin;
});
afterAll(() => { delete process.env.NED_CLAUDE_BIN; });

describe("versions and messages", () => {
  it("parses `claude --version` and compares against the minimum", () => {
    expect(cli.parseClaudeVersion("2.1.334 (Claude Code)")).toEqual([2, 1, 334]);
    expect(cli.parseClaudeVersion("1.0.83")).toEqual([1, 0, 83]);
    expect(cli.parseClaudeVersion("")).toBeNull();
    expect(cli.compareVersions("1.0.83", cli.MIN_CLAUDE_VERSION)).toBeLessThan(0);
    expect(cli.compareVersions("2.0.0", cli.MIN_CLAUDE_VERSION)).toBe(0);
    expect(cli.compareVersions("2.1.334", "2.1.40")).toBeGreaterThan(0);
    expect(cli.compareVersions("10.0.0", "9.9.9")).toBeGreaterThan(0);
  });

  it("tells an old CLI's answer from other failures", () => {
    expect(cli.outdatedOption("error: unknown option '--tools'")).toBe("--tools");
    expect(cli.outdatedOption("error: unknown command 'mcp'")).toBe("mcp");
    expect(cli.outdatedOption("API Error: 529 overloaded")).toBeNull();
    expect(cli.outdatedOption(undefined)).toBeNull();
  });

  it("claudeBin: NED_CLAUDE_BIN first, else the first claude on PATH", () => {
    stub("new", "2.1.0");
    expect(cli.claudeBin({ NED_CLAUDE_BIN: bin, PATH: "/nope" })).toBe(bin);
    expect(cli.claudeBin({ NED_CLAUDE_BIN: "/nope/claude", PATH: `/nope:${dir}` })).toBe(bin);
    expect(cli.claudeBin({ PATH: "/nope" })).toBe("claude");
  });
});

describe("unknown option → outdated, shown, skipped, cleared", () => {
  it("records it, exposes it on /api/state and /api/setup, skips the rest of the window, clears after a good run", async () => {
    stub("old", "1.0.83");
    const r1 = await runClaude("hi", OPTS);
    expect(r1.ok).toBe(false);
    expect(r1.error).toContain("claude CLI 가 너무 오래됨");
    expect(r1.error).toContain("--tools");
    expect(spawned()).toBe(1);
    expect(claudeRunning()).toBe(0);
    await cli.claudeVersionOf(bin); // the background `--version` read

    const st = await (await request("/api/state")).json() as { claude_cli: { status: string; path: string; version: string; min: string; reason: string } | null; claude_running: number };
    expect(st.claude_cli).toMatchObject({ status: "outdated", path: bin, version: "1.0.83", min: cli.MIN_CLAUDE_VERSION, reason: "unknown option '--tools'" });
    expect(st.claude_running).toBe(0);
    expect(claudeCliLine(st)).toContain(`${bin} v1.0.83, 필요 ≥ ${cli.MIN_CLAUDE_VERSION}`);

    sc.setSetupDeps({ probeMcp: async () => [], ghAuth: async () => true, identities: async () => '"Ned Local Signing"', claudeCli: async () => cli.claudeCliView() });
    const setup = await (await request("/api/setup?refresh=1")).json() as { claude_cli: { status: string }; complete: boolean };
    expect(setup.claude_cli.status).toBe("outdated");
    expect(setup.complete).toBe(false);
    expect(claudeCliRow(setup.claude_cli)).toMatchObject({ cls: "r", chip: "너무 오래됨" });

    // Same binary, same window: answered without spawning (one cycle's other sources).
    const r2 = await runClaude("hi", OPTS);
    expect(r2.ok).toBe(false);
    expect(r2.error).toContain("실행 건너뜀");
    expect(spawned()).toBe(1);

    // The binary was replaced (update / other install): tried at once, works → mark gone.
    stub("new", "2.1.334");
    const r3 = await runClaude("hi", OPTS);
    expect(r3.ok).toBe(true);
    expect(spawned()).toBe(2);
    const st2 = await (await request("/api/state")).json() as { claude_cli: unknown };
    expect(st2.claude_cli).toBeNull();
    expect(claudeCliLine(st2)).toBe("");
    const setup2 = await (await request("/api/setup")).json() as { claude_cli: { status: string } };
    expect(setup2.claude_cli.status).toBe("ok"); // cached check said outdated; the live mark is gone
  });

  it("one real try per OUTDATED_SKIP_MS window for the same binary", () => {
    stub("old", "1.0.83");
    const t0 = 1_000_000;
    cli.noteClaudeOutdated(bin, "--tools", t0);
    expect(cli.outdatedSkip(bin, t0 + 1000)).toContain("건너뜀");
    expect(cli.outdatedSkip(bin, t0 + cli.OUTDATED_SKIP_MS)).toBeNull(); // the window's try
    expect(cli.outdatedSkip(bin, t0 + cli.OUTDATED_SKIP_MS + 1000)).toContain("건너뜀");
    expect(cli.outdatedSkip(path.join(dir, "other-claude"), t0 + 1000)).toBeNull(); // another binary is not held back
    expect(cli.claudeCliOutdated()?.skipped).toBe(2);
  });

  it("outdatedFromRun: only no stream + exit ≠ 0 + a stderr line starting with commander's error", () => {
    const e = "error: unknown option '--tools'\n";
    expect(cli.outdatedFromRun({ sawStream: false, exitCode: 1, stderr: e })).toBe("--tools");
    expect(cli.outdatedFromRun({ sawStream: false, exitCode: 1, stderr: `some banner\n${e}` })).toBe("--tools");
    expect(cli.outdatedFromRun({ sawStream: true, exitCode: 1, stderr: e })).toBeNull();
    expect(cli.outdatedFromRun({ sawStream: false, exitCode: 0, stderr: e })).toBeNull();
    expect(cli.outdatedFromRun({ sawStream: false, exitCode: null, stderr: e })).toBeNull(); // killed by a signal
    expect(cli.outdatedFromRun({ sawStream: false, exitCode: 1, stderr: "warning: plugin x: unknown option '--foo' ignored\n" })).toBeNull();
    expect(cli.outdatedFromRun({ sawStream: false, exitCode: 1, stderr: "MCP error: unknown option '--foo'" })).toBeNull();
  });

  it("an is_error result whose text says unknown option is an ordinary failure", async () => {
    const res = JSON.stringify({ type: "result", is_error: true, result: "error: unknown option '--tools'", session_id: "s1" });
    fs.writeFileSync(bin, `#!/bin/sh\ncat >/dev/null\necho '${res}'\necho "error: unknown option '--tools'" >&2\nexit 1\n`);
    fs.chmodSync(bin, 0o755);
    const r = await runClaude("hi", OPTS);
    expect(r.ok).toBe(false);
    expect(cli.claudeCliOutdated()).toBeNull();
  });

  it("a stderr warning mentioning unknown option mid-line is not outdated", async () => {
    fs.writeFileSync(bin, `#!/bin/sh\ncat >/dev/null\necho "warning: hook foo: unknown option '--bar' (ignored)" >&2\nexit 1\n`);
    fs.chmodSync(bin, 0o755);
    const r = await runClaude("hi", OPTS);
    expect(r.ok).toBe(false);
    expect(cli.claudeCliOutdated()).toBeNull();
  });

  it("other failures do not mark it outdated", async () => {
    fs.writeFileSync(bin, `#!/bin/sh\ncat >/dev/null\necho "API Error: overloaded" >&2\nexit 1\n`);
    fs.chmodSync(bin, 0o755);
    const r = await runClaude("hi", OPTS);
    expect(r.ok).toBe(false);
    expect(cli.claudeCliOutdated()).toBeNull();
  });
});

describe("시작하기 probe (setup-check probeMcp)", () => {
  const withLlm = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = process.env.NED_NO_LLM;
    delete process.env.NED_NO_LLM;
    try { return await fn(); } finally { process.env.NED_NO_LLM = prev; }
  };

  it("counts toward claude_running while it runs and clears an outdated mark once init arrives", async () => {
    fs.writeFileSync(bin, `#!/bin/sh\ncat >/dev/null\nsleep 0.3\necho '{"type":"system","subtype":"init","session_id":"s1","mcp_servers":[{"name":"claude.ai Slack","status":"connected"}]}'\nsleep 5\n`);
    fs.chmodSync(bin, 0o755);
    cli.noteClaudeOutdated(path.join(dir, "older-claude"), "--tools");
    expect(cli.claudeCliOutdated()).not.toBeNull();
    await withLlm(async () => {
      const p = sc.probeMcp(false);
      await new Promise((r) => setTimeout(r, 100));
      expect(claudeRunning()).toBe(1);
      const servers = await p;
      expect(servers.map((s) => s.name)).toEqual(["claude.ai Slack"]);
    });
    expect(cli.claudeCliOutdated()).toBeNull();
    for (let i = 0; i < 50 && claudeRunning() > 0; i++) await new Promise((r) => setTimeout(r, 20)); // SIGTERM'd stub exits
    expect(claudeRunning()).toBe(0);
  });

  it("an old CLI's anchored error marks it outdated; the probe error says so", async () => {
    stub("old", "1.0.83");
    await withLlm(async () => {
      await expect(sc.probeMcp(false)).rejects.toThrow(/claude CLI 가 너무 오래됨/);
    });
    expect(cli.claudeCliOutdated()?.reason).toBe("unknown option '--tools'");
  });
});

describe("start-up version check", () => {
  it("below the minimum → outdated at once; at/above → ok", async () => {
    stub("old", "1.0.83");
    const v = await cli.checkClaudeCli();
    expect(v).toMatchObject({ status: "outdated", path: bin, version: "1.0.83", reason: `version 1.0.83 < ${cli.MIN_CLAUDE_VERSION}` });
    expect(cli.claudeCliOutdated()).not.toBeNull();
    expect(cli.formatClaudeCli(v)).toContain("너무 오래됨");

    stub("new", "2.1.334"); // replaced in place: new identity → read again
    const ok = await cli.checkClaudeCli();
    expect(ok).toMatchObject({ status: "ok", version: "2.1.334" });
    expect(cli.claudeCliOutdated()).toBeNull();
  });

  it("no claude anywhere → missing (시작하기 not complete)", async () => {
    const v = await cli.checkClaudeCli({ PATH: "/nope" });
    expect(v.status).toBe("missing");
    expect(sc.claudeCliReady(v)).toBe(false);
    expect(sc.claudeCliReady({ status: "unknown", path: null, version: null, min: "2.0.0" })).toBe(true);
  });
});
