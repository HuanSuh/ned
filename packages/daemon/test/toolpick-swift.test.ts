/**
 * Ned.app's claude / node choice (apps/menubar/Sources/Ned/ToolPick.swift): runs apps/menubar/scripts/check-tool-pick.sh
 * — swiftc compiles ToolPick.swift with its checks into a temp dir; the app is not built or launched, no real claude
 * runs. Skipped where swiftc is missing (Linux CI).
 */
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const hasSwiftc = spawnSync("/usr/bin/which", ["swiftc"]).status === 0;

describe.skipIf(!hasSwiftc)("ToolPick.swift (swiftc)", () => {
  it("version-unread claude never wins, failed checks keep the cache, chosen claude dir leads PATH, restart once per pair", () => {
    const out = execFileSync("bash", [path.join(root, "apps/menubar/scripts/check-tool-pick.sh")], { encoding: "utf8", timeout: 180_000 });
    expect(out).not.toContain("FAIL");
    expect(out).toContain("toolpick: ALL PASS");
  }, 200_000);
});
