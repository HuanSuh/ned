// Checks for Sources/Ned/ToolPick.swift — compiled on its own with swiftc by scripts/check-tool-pick.sh
// (no app launch, no real node / claude runs). Paths are made up.
import Foundation

var failures = 0
func check(_ ok: Bool, _ msg: String) {
    print("toolpick: \(ok ? "PASS" : "FAIL") — \(msg)")
    if !ok { failures += 1 }
}
typealias C = ToolPick.ClaudeCandidate
let old = C(path: "/usr/local/bin/claude", label: "zsh -lc", version: [1, 0, 83])
let new = C(path: "/Users/me/.local/bin/claude", label: "fallback dirs", version: [2, 1, 334])
let oldBlind = C(path: "/usr/local/bin/claude", label: "zsh -lc", version: [])
let newBlind = C(path: "/Users/me/.local/bin/claude", label: "fallback dirs", version: [])

// bestClaude
check(ToolPick.bestClaude([old, new]) == new, "highest version wins over PATH order")
check(ToolPick.bestClaude([oldBlind, new]) == new, "unreadable version (first on PATH) loses to a readable one")
check(ToolPick.bestClaude([new, oldBlind]) == new, "readable beats unreadable in either order")
check(ToolPick.bestClaude([old, newBlind]) == old, "a readable old version still beats an unreadable one (outdated → daemon flags it)")
check(ToolPick.bestClaude([oldBlind, newBlind]) == oldBlind, "all unreadable → first, and not verified")
check(ToolPick.bestClaude([oldBlind, newBlind])?.verified == false, "all unreadable → verified=false")
check(ToolPick.bestClaude([]) == nil, "no candidates → nil")
check(ToolPick.bestClaude([new, C(path: new.path, label: "zsh -lic", version: [2, 1, 400])]) == new, "same path counted once")

// merged (what the cache keeps)
check(ToolPick.merged(fresh: oldBlind.path, verified: false, cached: new.path) == new.path, "all version checks failed → cached value kept")
check(ToolPick.merged(fresh: new.path, verified: true, cached: old.path) == new.path, "verified fresh value replaces the cache")
check(ToolPick.merged(fresh: oldBlind.path, verified: false, cached: nil) == oldBlind.path, "nothing cached → unverified value taken")
check(ToolPick.merged(fresh: nil, verified: false, cached: new.path) == new.path, "nothing found → cached value kept")

// daemonPath
let execs: Set<String> = ["/Users/me/.nvm/versions/node/v22.1.0/bin/node", "/Users/me/.nvm/versions/node/v22.1.0/bin/claude",
                          "/Users/me/.local/bin/claude", "/usr/local/bin/claude", "/usr/local/bin/node"]
let isExec = { (p: String) in execs.contains(p) }
let fixed = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]
let p1 = ToolPick.daemonPath(node: "/Users/me/.nvm/versions/node/v22.1.0/bin/node", claude: "/Users/me/.local/bin/claude", fixed: fixed, inherited: ["/usr/local/bin", "/usr/bin"], isExec: isExec)
check(p1.first == "/Users/me/.local/bin", "node dir holds another claude → chosen claude dir first: \(p1.prefix(3))")
check(p1.firstIndex(of: "/Users/me/.local/bin")! < p1.firstIndex(of: "/usr/local/bin")!, "chosen claude dir ahead of /usr/local/bin (stale claude)")
check(Set(p1).count == p1.count, "no duplicate dirs")
let p2 = ToolPick.daemonPath(node: "/opt/homebrew/bin/node", claude: "/Users/me/.local/bin/claude", fixed: fixed, inherited: [], isExec: isExec)
check(p2.prefix(2) == ["/opt/homebrew/bin", "/Users/me/.local/bin"], "node dir without a claude → node dir, then claude dir: \(p2.prefix(2))")
let p3 = ToolPick.daemonPath(node: "/Users/me/.nvm/versions/node/v22.1.0/bin/node", claude: "/usr/local/bin/claude", fixed: fixed, inherited: [], isExec: isExec)
check(p3.first == "/Users/me/.nvm/versions/node/v22.1.0/bin", "claude dir with its own (old) node → node dir stays first (NED_CLAUDE_BIN pins claude)")

// restartTarget
let run = (node: Optional("/n/node"), claude: Optional("/usr/local/bin/claude"))
let k = ToolPick.restartTarget(running: run, cached: ("/n/node", "/Users/me/.local/bin/claude"), alreadyTried: [])
check(k != nil, "cache names another claude than the child runs → restart")
check(ToolPick.restartTarget(running: run, cached: ("/n/node", "/Users/me/.local/bin/claude"), alreadyTried: [k!]) == nil, "same pair already restarted for → no loop")
check(ToolPick.restartTarget(running: run, cached: (run.node, run.claude), alreadyTried: []) == nil, "unchanged → no restart")
check(ToolPick.restartTarget(running: nil, cached: ("/n/node", "/x/claude"), alreadyTried: []) == nil, "not our child (external / none) → no restart")
check(ToolPick.restartTarget(running: run, cached: ("/other/node", run.claude), alreadyTried: []) != nil, "node changed → restart")

print("toolpick: \(failures == 0 ? "ALL PASS" : "\(failures) FAILED")")
exit(failures == 0 ? 0 : 1)
