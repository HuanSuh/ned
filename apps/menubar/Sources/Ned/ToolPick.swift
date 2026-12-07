import Foundation

/// Pure decisions behind ToolResolver / DaemonManager (Foundation only, no process runs) — checked by
/// `apps/menubar/scripts/check-tool-pick.sh` (swiftc + selftest/ToolPickCheck.swift, no app launch).
///
/// Seen live: two claude installs (a stale npm-global 1.x without `--tools`, a current 2.x). One refresh could read
/// neither version, kept the first on PATH (the 1.x) and cached it; the daemon then ran it for days. So:
/// a candidate whose version could not be read never beats one whose version was read; a search that read no version
/// at all does not overwrite the last verified value; and the daemon's PATH puts the chosen claude's directory ahead
/// of any other directory holding a different claude.
enum ToolPick {
    struct ClaudeCandidate: Equatable, Sendable {
        var path: String
        var label: String
        /// [] = `claude --version` could not be read.
        var version: [Int]
        var verified: Bool { !version.isEmpty }
    }

    /// Highest readable version wins (first seen on a tie); unreadable ones only when no version was read at all
    /// (then the first of them). Duplicated paths count once.
    static func bestClaude(_ cands: [ClaudeCandidate]) -> ClaudeCandidate? {
        var seen = Set<String>()
        let uniq = cands.filter { seen.insert($0.path).inserted }
        var best: ClaudeCandidate? = nil
        for c in uniq where c.verified {
            if best == nil || best!.version.lexicographicallyPrecedes(c.version) { best = c }
        }
        return best ?? uniq.first
    }

    /// What to cache from a fresh search: a value whose version check failed does not replace a cached one
    /// (the last verified value stays); with nothing cached it is taken as is.
    static func merged(fresh: String?, verified: Bool, cached: String?) -> String? {
        guard let f = fresh else { return cached }
        if verified { return f }
        return cached ?? f
    }

    /// The daemon's PATH: the chosen node's and claude's directories first, then `fixed`, then the inherited PATH,
    /// de-duplicated. The claude directory goes ahead of the node directory when the node directory holds another
    /// claude (e.g. an npm-global claude next to nvm's node) and the claude directory has no node of its own.
    /// `NED_CLAUDE_BIN` pins the claude anyway; PATH order keeps shells and scripts consistent with it.
    static func daemonPath(node: String?, claude: String?, fixed: [String], inherited: [String], isExec: (String) -> Bool) -> [String] {
        let nodeDir = node.map { ($0 as NSString).deletingLastPathComponent }
        let claudeDir = claude.map { ($0 as NSString).deletingLastPathComponent }
        var head = [nodeDir, claudeDir].compactMap { $0 }
        if let nd = nodeDir, let cd = claudeDir, nd != cd, isExec(nd + "/claude"), !isExec(cd + "/node") {
            head = [cd, nd]
        }
        var seen = Set<String>()
        return (head + fixed + inherited).filter { !$0.isEmpty && seen.insert($0).inserted }
    }

    /// After a background refresh: the (node, claude) a restart should bring up, or nil — nothing changed, we are
    /// not the daemon's owner, or that exact pair was already restarted for once (no restart loops).
    static func restartTarget(running: (node: String?, claude: String?)?, cached: (node: String?, claude: String?), alreadyTried: Set<String>) -> String? {
        guard let running else { return nil }
        guard cached.node != nil, cached.node != running.node || cached.claude != running.claude else { return nil }
        let key = "node=\(cached.node ?? "nil") claude=\(cached.claude ?? "nil")"
        return alreadyTried.contains(key) ? nil : key
    }
}

/// A value shared across threads behind a lock (version checks in parallel, pipe readers handing over their data).
final class LockedBox<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var v: T
    init(_ v: T) { self.v = v }
    var value: T { lock.lock(); defer { lock.unlock() }; return v }
    func update(_ f: (inout T) -> Void) { lock.lock(); defer { lock.unlock() }; f(&v) }
}
