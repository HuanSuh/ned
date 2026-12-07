import Foundation
import AppKit
import os

private let dlog = Logger(subsystem: "com.ned.menubar", category: "daemon")

/// Owns the Ned daemon (`node packages/daemon/dist/cli.js run`) for the life of the app.
///
/// - Something healthy already answers `/api/state` (e.g. the old LaunchAgent): adopt it, spawn nothing.
/// - Otherwise spawn it as a child, restart with backoff when it exits (max 5 in 10 min),
///   and SIGTERM → SIGKILL it when the app quits.
/// - App lines and the child's stdout/stderr share `$NED_HOME/logs/app-daemon.log`.
@MainActor
final class DaemonManager: ObservableObject {
    static let shared = DaemonManager()

    enum Status: Equatable {
        case checking
        case starting(pid: Int32)
        case running(pid: Int32)
        case external(pid: Int?)
        case failed(String)
    }

    /// Start-up progress for the boot screen (dashboard window) and the menu: 도구 찾는 중 → 데몬 시작 → 연결 확인 → 대시보드 로드.
    enum BootStage: Int, CaseIterable, Sendable {
        case tools, spawn, connect, dashboard
        var label: String {
            switch self {
            case .tools: return "도구 찾는 중"
            case .spawn: return "데몬 시작"
            case .connect: return "연결 확인"
            case .dashboard: return "대시보드 로드"
            }
        }
    }

    @Published private(set) var status: Status = .checking
    @Published private(set) var repoPath: String?
    @Published private(set) var bootStage: BootStage = .tools
    /// While ToolResolver runs (the slow part of a cold start).
    @Published private(set) var resolvingTools = false
    /// Start of the current boot (app launch / restart) — the boot screen's elapsed seconds.
    private(set) var bootStartedAt = Date()
    var bootElapsed: Double { Date().timeIntervalSince(bootStartedAt) }
    var isBooting: Bool {
        switch status { case .checking, .starting: return true; default: return false }
    }

    private var process: Process?
    private var logFD: Int32 = -1
    private var stopping = false
    private var exits: [Date] = []
    private var healthTimer: Timer?
    private var externalMisses = 0
    private var pendingRestart: DispatchWorkItem?
    /// node / claude the child we spawned runs with (nil while we own no child) — compared after a tool cache refresh.
    private var runningTools: (node: String?, claude: String?)?
    /// (node, claude) pairs an automatic restart was already made for: at most once each per app run (no loops).
    private var autoRestartedFor = Set<String>()
    private var autoRestartTask: Task<Void, Never>?

    private let maxRestarts = 5
    private let restartWindow: TimeInterval = 600

    var isHealthy: Bool {
        switch status { case .running, .external: return true; default: return false }
    }

    var statusLine: String {
        switch status {
        case .checking: return resolvingTools ? "node·claude 찾는 중…" : "데몬 확인 중…"
        case .starting(let pid): return "데몬 시작 중… (pid \(pid))"
        case .running(let pid): return "데몬 실행 중 (pid \(pid))"
        case .external(let pid): return "외부 데몬 사용 중" + (pid.map { " (pid \($0))" } ?? "") + " — external"
        case .failed(let msg): return "데몬 실패: \(msg)"
        }
    }

    // MARK: lifecycle

    func start() {
        openLog()
        note("app launch: NED_HOME=\(AppConfig.home) port=\(AppConfig.port) bundle=\(Bundle.main.bundlePath)")
        Task { await adoptOrSpawn() }
        healthTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.tick() }
        }
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor in await self?.checkAfterWake() }
        }
    }

    private var wakeObserver: NSObjectProtocol?
    private var wakeCheck: Task<Void, Never>?

    /// After sleep the child may be alive but wedged (timers/sockets stalled) or dead. Probe for
    /// up to ~10 s (network can lag right after wake); if still unhealthy, restart and log it.
    func checkAfterWake(attempts: Int = 3, interval: TimeInterval = 3) async {
        wakeCheck?.cancel()
        let t = Task { @MainActor [weak self] in
            guard let self else { return }
            self.note("wake: checking daemon health (status: \(self.statusLine))")
            for i in 1...attempts {
                try? await Task.sleep(nanoseconds: UInt64(interval * 1_000_000_000))
                if Task.isCancelled || self.stopping { return }
                if await Self.probe(timeout: 2) != nil {
                    self.note("wake: daemon healthy (probe \(i)/\(attempts))")
                    if case .starting(let pid) = self.status { self.markHealthy(pid) }
                    return
                }
            }
            if Task.isCancelled || self.stopping { return }
            if AppConfig.env["NED_NO_DAEMON"] == "1" { self.note("wake: daemon unhealthy, NED_NO_DAEMON=1 — not restarting"); return }
            self.note("wake: daemon unhealthy after \(attempts) probes (~\(Int(Double(attempts) * (interval + 2)))s) — restarting")
            self.pendingRestart?.cancel()
            // A wedged child may not act on SIGTERM; don't let `restart()` block on it.
            // `stopping` + clearing `process` keeps childExited from scheduling a second (backoff) spawn.
            if let p = self.process, p.isRunning {
                let pid = p.processIdentifier
                self.stopping = true
                kill(pid, SIGTERM)
                let deadline = Date().addingTimeInterval(3)
                while p.isRunning && Date() < deadline { try? await Task.sleep(nanoseconds: 100_000_000) }
                if p.isRunning { self.note("wake: daemon pid \(pid) ignored SIGTERM — SIGKILL"); kill(pid, SIGKILL); p.waitUntilExit() }
                self.process = nil
                self.stopping = false
            }
            self.restart()
        }
        wakeCheck = t
        await t.value
    }

    /// `--wake-selftest` (use with a throwaway NED_HOME / NED_PORT): wait for the spawned child,
    /// SIGSTOP it to fake a wedged-after-sleep daemon, run the same wake check, and log whether a
    /// new healthy pid came up. Then quit.
    func wakeSelfTest() async {
        func waitRunning(_ secs: Int, not old: Int32? = nil) async -> Int32? {
            for _ in 0..<(secs * 2) {
                if case .running(let pid) = status, pid != old { return pid }
                try? await Task.sleep(nanoseconds: 500_000_000)
            }
            return nil
        }
        guard let pid = await waitRunning(40) else { note("wake selftest: FAIL — daemon never became healthy (\(statusLine))"); NSApp.terminate(nil); return }
        note("wake selftest: daemon pid \(pid) healthy — SIGSTOP to simulate a wedged daemon")
        kill(pid, SIGSTOP)
        await checkAfterWake(attempts: 2, interval: 2)
        let fresh = await waitRunning(40, not: pid)
        note("wake selftest: \(fresh.map { "PASS — restarted, new pid \($0) healthy (old \(pid))" } ?? "FAIL — no new healthy daemon (\(statusLine))")")
        NSApp.terminate(nil)
    }

    /// Called from applicationWillTerminate: SIGTERM, wait up to 3 s, then SIGKILL.
    func stopSync() {
        stopping = true
        healthTimer?.invalidate()
        pendingRestart?.cancel()
        guard let p = process, p.isRunning else { return }
        let pid = p.processIdentifier
        note("app quit: SIGTERM daemon pid \(pid)")
        kill(pid, SIGTERM)
        let deadline = Date().addingTimeInterval(3)
        while p.isRunning && Date() < deadline { usleep(50_000) }
        if p.isRunning {
            note("daemon pid \(pid) ignored SIGTERM — SIGKILL")
            kill(pid, SIGKILL)
            p.waitUntilExit()
        }
        note("daemon pid \(pid) stopped (status \(p.terminationStatus))")
    }

    /// Menu: '재시작' / after the repo path changes.
    func restart() {
        exits.removeAll()
        if let p = process, p.isRunning {
            stopping = true
            kill(p.processIdentifier, SIGTERM)
            p.waitUntilExit()
            stopping = false
        }
        process = nil
        status = .checking
        bootStartedAt = Date()
        Task { await adoptOrSpawn() }
    }

    func setRepoPath(_ path: String) {
        AppConfig.defaults.set(path, forKey: AppConfig.repoPathKey)
        note("repo path set to \(path)")
        if case .external = status { repoPath = Self.resolveRepo(); return }
        restart()
    }

    func openLog() {
        if logFD >= 0 { return }
        try? FileManager.default.createDirectory(atPath: AppConfig.logsDir, withIntermediateDirectories: true)
        logFD = open(AppConfig.daemonLogPath, O_WRONLY | O_APPEND | O_CREAT, 0o644)
    }

    func revealLog() {
        NSWorkspace.shared.open(URL(fileURLWithPath: AppConfig.daemonLogPath))
    }

    // MARK: core

    private func adoptOrSpawn() async {
        repoPath = Self.resolveRepo()
        bootStage = .tools
        if let pid = await Self.probe(timeout: 2) {
            if process == nil {
                status = .external(pid: pid)
                bootStage = .dashboard
                note("healthy daemon already on :\(AppConfig.port) (pid \(pid.map(String.init) ?? "?")) — adopting, not spawning")
                return
            }
        }
        await spawn()
    }

    private func spawn() async {
        guard !stopping else { return }
        if AppConfig.env["NED_NO_DAEMON"] == "1" {
            fail("NED_NO_DAEMON=1 — 데몬을 띄우지 않음 (fixture 모드)")
            return
        }
        guard let repo = repoPath ?? Self.resolveRepo() else {
            fail("저장소 위치를 찾을 수 없음 — 메뉴의 '저장소 위치…'로 지정")
            return
        }
        repoPath = repo
        let cli = repo + "/packages/daemon/dist/cli.js"
        guard FileManager.default.fileExists(atPath: cli) else {
            fail("\(cli) 없음 — 저장소에서 pnpm -r build 필요")
            return
        }
        bootStage = .tools
        resolvingTools = true
        let (tools, hit, secs) = await Task.detached { ToolResolver.resolveCached(AppConfig.toolCacheDefaults) }.value
        resolvingTools = false
        note("resolved node=\(tools.node ?? "nil") claude=\(tools.claude ?? "nil") (\(tools.source), \(String(format: "%.1f", secs))s)")
        for n in tools.notes { note("tool search: \(n)") }
        if hit { refreshToolCacheInBackground() }
        guard !stopping else { return }
        bootStage = .spawn
        guard let node = tools.node else {
            fail("node 를 찾을 수 없음")
            return
        }
        if tools.claude == nil { note("warning: claude not found — briefings will fail until it is on PATH") }

        var env = ProcessInfo.processInfo.environment
        env["PATH"] = ToolPick.daemonPath(
            node: tools.node, claude: tools.claude,
            fixed: ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"],
            inherited: (env["PATH"] ?? "").split(separator: ":").map(String.init),
            isExec: { FileManager.default.isExecutableFile(atPath: $0) }
        ).joined(separator: ":")
        // The daemon spawns exactly this claude (packages/daemon/src/claude-cli.ts claudeBin), not whatever PATH finds first.
        if let c = tools.claude { env["NED_CLAUDE_BIN"] = c } else { env.removeValue(forKey: "NED_CLAUDE_BIN") }
        env["NED_PORT"] = String(AppConfig.port)
        env["NED_HOME"] = AppConfig.home
        // The app posts notifications itself (Notifier); the daemon must not add osascript banners.
        env["NED_NOTIFY"] = "app"

        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        p.arguments = [cli, "run"]
        p.currentDirectoryURL = URL(fileURLWithPath: repo + "/packages/daemon")
        p.environment = env
        if logFD >= 0 {
            let h = FileHandle(fileDescriptor: logFD, closeOnDealloc: false)
            p.standardOutput = h
            p.standardError = h
        }
        p.standardInput = FileHandle.nullDevice
        p.terminationHandler = { [weak self] proc in
            let code = proc.terminationStatus, reason = proc.terminationReason
            Task { @MainActor in self?.childExited(proc, code: code, signaled: reason == .uncaughtSignal) }
        }
        do {
            try p.run()
        } catch {
            fail("spawn 실패: \(error.localizedDescription)")
            return
        }
        process = p
        runningTools = (node, tools.claude)
        status = .starting(pid: p.processIdentifier)
        bootStage = .connect
        watchUntilHealthy(pid: p.processIdentifier)
        note("spawned daemon pid \(p.processIdentifier): \(node) \(cli) run (PATH=\(env["PATH"] ?? ""), NED_CLAUDE_BIN=\(env["NED_CLAUDE_BIN"] ?? "unset"), NED_NO_LLM=\(env["NED_NO_LLM"] ?? "unset"), NED_NOTIFY=\(env["NED_NOTIFY"] ?? "unset"))")
    }

    private func childExited(_ proc: Process, code: Int32, signaled: Bool) {
        guard proc === process else { return }
        process = nil
        runningTools = nil
        note("daemon pid \(proc.processIdentifier) exited (\(signaled ? "signal" : "code") \(code))")
        guard !stopping else { return }
        let now = Date()
        exits = exits.filter { now.timeIntervalSince($0) < restartWindow } + [now]
        if exits.count > maxRestarts {
            fail("10분 안에 \(maxRestarts)번 넘게 종료됨 — 로그 확인 후 '다시 시작'")
            return
        }
        let delay = min(pow(2, Double(exits.count - 1)), 30)
        note("restarting in \(Int(delay))s (\(exits.count)/\(maxRestarts) in 10 min)")
        status = .checking
        bootStartedAt = Date()
        let w = DispatchWorkItem { [weak self] in Task { @MainActor in await self?.adoptOrSpawn() } }
        pendingRestart = w
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: w)
    }

    /// The 5 s health tick alone added up to 5 s to every start; probe a fresh child every 0.4 s (≤ 60 s) instead.
    private func watchUntilHealthy(pid: Int32) {
        Task { @MainActor [weak self] in
            for _ in 0..<150 {
                try? await Task.sleep(nanoseconds: 400_000_000)
                guard let self, self.status == .starting(pid: pid) else { return }
                if await Self.probe(timeout: 1) != nil, self.status == .starting(pid: pid) { self.markHealthy(pid); return }
            }
        }
    }

    private func markHealthy(_ pid: Int32) {
        status = .running(pid: pid)
        bootStage = .dashboard
        note("daemon pid \(pid) healthy on :\(AppConfig.port) (\(String(format: "%.1f", bootElapsed))s after boot start)")
    }

    /// After a cache hit: run the full (slow) search off the main thread and update the cache — a value whose version
    /// could not be read never replaces a cached one (ToolPick.merged). If the cache then names another node or claude
    /// than the running child uses, the daemon is restarted once for that pair (after its claude runs finish) — a
    /// stale tool must not keep running until some later restart (seen: 4 days of `unknown option '--tools'`).
    private func refreshToolCacheInBackground() {
        Task.detached(priority: .utility) {
            let t0 = Date()
            let full = ToolResolver.resolve(retryVersion: true)
            let secs = Date().timeIntervalSince(t0)
            await MainActor.run {
                let me = DaemonManager.shared
                for n in full.notes { me.note("tool cache refresh: \(n)") }
                guard full.node != nil else { me.note("tool cache refresh: full search found no node (\(String(format: "%.1f", secs))s) — cache kept"); return }
                let d = AppConfig.toolCacheDefaults
                let old = "node=\(d.string(forKey: ToolResolver.Cache.nodeKey) ?? "nil") claude=\(d.string(forKey: ToolResolver.Cache.claudeKey) ?? "nil")"
                let saved = ToolResolver.Cache.saveMerged(full, d)
                let kept = [full.node != saved.node ? "node (version unread)" : nil, full.claude != saved.claude ? "claude (no version read)" : nil].compactMap { $0 }
                let keptNote = kept.isEmpty ? "" : " — kept cached \(kept.joined(separator: ", "))"
                let now = "node=\(saved.node ?? "nil") claude=\(saved.claude ?? "nil")"
                me.note("tool cache refresh: \(old == now ? "unchanged" : "updated \(old) → \(now)") (\(full.source), \(String(format: "%.1f", secs))s)\(keptNote)")
                me.applyRefreshedTools(saved)
            }
        }
    }

    /// The cache now names other tools than the child runs with → restart it (once per pair), after in-flight claude
    /// runs finish (GET /api/state `claude_running`, polled every 15 s, at most 10 min). Adopted (external) daemons are left alone.
    private func applyRefreshedTools(_ cached: ToolResolver.Result) {
        guard process != nil,
              let key = ToolPick.restartTarget(running: runningTools, cached: (cached.node, cached.claude), alreadyTried: autoRestartedFor) else { return }
        autoRestartedFor.insert(key)
        let was = "node=\(runningTools?.node ?? "nil") claude=\(runningTools?.claude ?? "nil")"
        note("tool cache refresh: daemon runs \(was), cache now \(key) — restarting the daemon to apply it")
        autoRestartTask?.cancel()
        autoRestartTask = Task { @MainActor [weak self] in
            // A child still starting: let it come up first (≤ 90 s) so claude_running can be read.
            for _ in 0..<90 {
                guard let self, !Task.isCancelled, !self.stopping, self.process != nil else { return }
                if case .starting = self.status { try? await Task.sleep(nanoseconds: 1_000_000_000) } else { break }
            }
            for i in 0..<40 {
                guard let self, !Task.isCancelled, !self.stopping else { return }
                let busy = await Self.claudeRunning(timeout: 2) ?? 0
                if busy == 0 { break }
                if i == 0 { self.note("tool cache refresh: waiting for \(busy) claude run(s) to finish before the restart") }
                if i == 39 { self.note("tool cache refresh: claude still running after 10 min — restarting anyway"); break }
                try? await Task.sleep(nanoseconds: 15_000_000_000)
            }
            guard let self, !Task.isCancelled, !self.stopping, self.process != nil else { return }
            self.note("tool cache refresh: restarting daemon for \(key)")
            self.restart()
        }
    }

    /// GET /api/state `claude_running` (claude processes the daemon has in flight); nil = no answer / older daemon.
    nonisolated static func claudeRunning(timeout: TimeInterval) async -> Int? {
        var req = URLRequest(url: AppConfig.baseURL.appendingPathComponent("api/state"))
        req.timeoutInterval = timeout
        req.cachePolicy = .reloadIgnoringLocalCacheData
        guard let (data, resp) = try? await URLSession.shared.data(for: req),
              (resp as? HTTPURLResponse)?.statusCode == 200,
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return obj["claude_running"] as? Int
    }

    private func tick() async {
        switch status {
        case .starting(let pid):
            if await Self.probe(timeout: 2) != nil, status == .starting(pid: pid) {
                markHealthy(pid)
            }
        case .external:
            if let pid = await Self.probe(timeout: 2) {
                externalMisses = 0
                status = .external(pid: pid)
            } else {
                externalMisses += 1
                if externalMisses >= 3 {
                    externalMisses = 0
                    note("external daemon stopped answering — taking over")
                    status = .checking
                    await spawn()
                }
            }
        default:
            break
        }
    }

    private func fail(_ msg: String) {
        status = .failed(msg)
        note("error: \(msg)")
    }

    func note(_ msg: String) {
        dlog.info("\(msg, privacy: .public)")
        guard logFD >= 0 else { return }
        let line = "[ned.app \(ISO8601DateFormatter().string(from: Date()))] \(msg)\n"
        line.withCString { _ = write(logFD, $0, strlen($0)) }
    }

    // MARK: helpers

    /// `nil` = nothing healthy. Inner optional = healthy, pid if the state reported one.
    nonisolated static func probe(timeout: TimeInterval) async -> Int?? {
        var req = URLRequest(url: AppConfig.baseURL.appendingPathComponent("api/state"))
        req.timeoutInterval = timeout
        req.cachePolicy = .reloadIgnoringLocalCacheData
        guard let (data, resp) = try? await URLSession.shared.data(for: req),
              (resp as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        return .some(obj?["daemon_pid"] as? Int)
    }

    /// The app bundle's nearest ancestor holding `packages/daemon` (dev builds live in
    /// `apps/menubar/.build`), else the `nedRepoPath` user default.
    static func resolveRepo() -> String? {
        let fm = FileManager.default
        let isRepo = { (p: String) in fm.fileExists(atPath: p + "/packages/daemon/package.json") }
        // Tests: run a built checkout's daemon from a dev bundle elsewhere (e.g. a worktree without dist/).
        if let r = AppConfig.env["NED_REPO"], isRepo(r) { return r }
        var url = Bundle.main.bundleURL
        while url.path != "/" {
            url.deleteLastPathComponent()
            if isRepo(url.path) { return url.path }
        }
        if let saved = AppConfig.defaults.string(forKey: AppConfig.repoPathKey), isRepo(saved) { return saved }
        return nil
    }
}

/// Finds `node` and `claude` the way the user's terminal would.
///
/// nvm/fnm usually hook in from `.zshrc`, which only an *interactive* shell reads, so `zsh -lc`
/// alone can return a stale system node (seen: /usr/local/bin/node v16, which crashes hono).
/// Order: `zsh -lc`, nvm's default alias (~/.nvm/alias/default), then well-known dirs; the first node with
/// major ≥ 18 wins. `zsh -lic` is the last resort (only when that finds no node ≥ 18 or no claude): an
/// interactive shell runs the whole `.zshrc` (oh-my-zsh, p10k, PATH entries and scripts under ~/Documents…),
/// and that is what made macOS ask Ned.app for 문서 폴더 access.
enum ToolResolver {
    struct Result: Sendable {
        var node: String?; var claude: String?; var source: String
        /// `node --version` / `claude --version` was read for the chosen one (false = picked blind, see ToolPick).
        var nodeVerified = false
        var claudeVerified = false
        /// Why version checks failed etc. — logged by DaemonManager.
        var notes: [String] = []
    }
    static let minNodeMajor = 18

    // MARK: last-good cache (UserDefaults toolCache.node / .claude / .version)

    /// The slow search (`zsh -lic` / `zsh -lc`, 8 s timeout each) took 15–21 s per launch. The last paths that
    /// worked are kept here; a launch whose cached node still runs `--version` (≥ 18, 3 s timeout) uses them at once.
    enum Cache {
        static let nodeKey = "toolCache.node", claudeKey = "toolCache.claude", versionKey = "toolCache.version"

        /// Cached tools if still usable: node executable + `node --version` major ≥ 18; a cached claude must
        /// still be executable (a cache saved without claude stays without one). `nil` = miss.
        static func load(_ d: UserDefaults) -> Result? {
            guard let node = d.string(forKey: nodeKey), FileManager.default.isExecutableFile(atPath: node) else { return nil }
            let claude = d.string(forKey: claudeKey)
            if let c = claude, !FileManager.default.isExecutableFile(atPath: c) { return nil }
            guard let major = nodeMajor(node), major >= minNodeMajor else { return nil }
            return Result(node: node, claude: claude, source: "cache hit, node v\(major)" + (claude == nil ? ", claude none" : ""))
        }

        static func save(_ r: Result, _ d: UserDefaults) {
            guard let node = r.node else { return }
            d.set(node, forKey: nodeKey)
            if let c = r.claude { d.set(c, forKey: claudeKey) } else { d.removeObject(forKey: claudeKey) }
            d.set(r.source, forKey: versionKey)
        }

        static func matches(_ r: Result, _ d: UserDefaults) -> Bool {
            d.string(forKey: nodeKey) == r.node && d.string(forKey: claudeKey) == r.claude
        }

        /// Save a fresh search, but a node / claude whose version could not be read does not replace the cached
        /// (last verified) one (ToolPick.merged). Returns what is cached now.
        @discardableResult
        static func saveMerged(_ r: Result, _ d: UserDefaults) -> Result {
            var m = r
            let usable = { (k: String) in d.string(forKey: k).flatMap { FileManager.default.isExecutableFile(atPath: $0) ? $0 : nil } }
            m.node = ToolPick.merged(fresh: r.node, verified: r.nodeVerified, cached: usable(nodeKey))
            m.claude = ToolPick.merged(fresh: r.claude, verified: r.claudeVerified, cached: usable(claudeKey))
            if m.node != r.node || m.claude != r.claude { m.source += " (kept cached " + [m.node != r.node ? "node" : nil, m.claude != r.claude ? "claude" : nil].compactMap { $0 }.joined(separator: ", ") + ")" }
            save(m, d)
            return m
        }

        static func clear(_ d: UserDefaults) { for k in [nodeKey, claudeKey, versionKey] { d.removeObject(forKey: k) } }
    }

    /// Cache first, else the full search (and the result is cached). `hit` tells the caller to refresh the cache
    /// in the background with `resolve()` so a newer node/claude is picked up from the next restart on.
    static func resolveCached(_ d: UserDefaults) -> (result: Result, hit: Bool, seconds: Double) {
        let t0 = Date()
        if let r = Cache.load(d) { return (r, true, Date().timeIntervalSince(t0)) }
        var r = resolve()
        if r.node != nil {
            // A cached claude still executable beats one picked without a readable version (ToolPick.merged).
            let notes = r.notes
            r = Cache.saveMerged(r, d)
            r.notes = notes
        }
        r.source = "cache miss — " + r.source
        return (r, false, Date().timeIntervalSince(t0))
    }

    /// `retryVersion`: retry a timed-out `claude --version` once — background refresh only (see claudeVersion).
    static func resolve(retryVersion: Bool = false) -> Result {
        var nodes: [(String, String)] = [], claudes: [(String, String)] = []
        func shell(_ flags: String) {
            for line in loginShell(flags, "command -v node; command -v claude") {
                if line.hasSuffix("/node") { nodes.append((line, "zsh \(flags)")) }
                if line.hasSuffix("/claude") { claudes.append((line, "zsh \(flags)")) }
            }
        }
        shell("-lc")
        if let d = nvmDefaultDir(), isExec(d + "/node") { nodes.append((d + "/node", "nvm default")) }
        for d in fallbackDirs() {
            if isExec(d + "/node") { nodes.append((d + "/node", "fallback dirs")) }
            if isExec(d + "/claude") { claudes.append((d + "/claude", "fallback dirs")) }
        }
        // Interactive shell only as the last resort — it reads the whole .zshrc (see the type comment).
        if claudes.isEmpty || !nodes.contains(where: { (nodeMajor($0.0) ?? 0) >= minNodeMajor }) {
            let tail = nodes.count
            shell("-lic")
            nodes = Array(nodes[tail...]) + nodes[..<tail]   // what the terminal resolves beats our guesses
        }
        var r = Result(node: nil, claude: nil, source: "")
        var tried: [String] = []
        for (n, label) in nodes where !tried.contains(n) {
            tried.append(n)
            let major = nodeMajor(n)
            if let major, major >= minNodeMajor { r.node = n; r.nodeVerified = true; r.source = "node via \(label) v\(major)"; break }
        }
        if r.node == nil, let first = nodes.first { r.node = first.0; r.source = "node via \(first.1) (version check failed)" }
        // claude: several installs may coexist (e.g. a stale npm-global 1.x next to ~/.local/bin/claude 2.x). Pick the
        // highest readable version, not the first on PATH; one whose version can't be read never beats one that can
        // (ToolPick.bestClaude). The chosen node's dir goes on PATH for the check: an npm install is a
        // `#!/usr/bin/env node` script, and Ned.app's own PATH (launchd) has no node — its `--version` printed nothing.
        let nodeDir = r.node.map { ($0 as NSString).deletingLastPathComponent }
        // All candidates are checked in parallel (boot waits for the slowest one, not the sum); a timeout is retried
        // only when `retryVersion` (the background refresh) — the boot path never waits twice.
        var seenClaude = Set<String>()
        let uniq = claudes.filter { seenClaude.insert($0.0).inserted }
        let checks = LockedBox(Array<(version: [Int], failure: String?)>(repeating: ([], nil), count: uniq.count))
        DispatchQueue.concurrentPerform(iterations: uniq.count) { i in
            let v = claudeVersion(uniq[i].0, nodeDir: nodeDir, retry: retryVersion)
            checks.update { $0[i] = v }
        }
        var cands: [ToolPick.ClaudeCandidate] = []
        for (i, (c, label)) in uniq.enumerated() {
            let (v, why) = checks.value[i]
            if let why { r.notes.append("claude --version failed for \(c): \(why)") }
            cands.append(.init(path: c, label: label, version: v))
        }
        if let b = ToolPick.bestClaude(cands) {
            r.claude = b.path
            r.claudeVerified = b.verified
            r.source += ", claude via \(b.label) " + (b.verified ? "v" + b.version.map(String.init).joined(separator: ".") : "(version unread)")
            if seenClaude.count > 1 { r.source += " (of \(seenClaude.count) installs)" }
        } else {
            r.source += ", claude via none"
        }
        if tried.count > 1 { r.source += "; node candidates: " + tried.joined(separator: " ") }
        return r
    }

    static func nodeMajor(_ node: String) -> Int? {
        let out = run(node, ["--version"], timeout: 3).trimmingCharacters(in: .whitespacesAndNewlines)
        return Int(out.dropFirst().split(separator: ".").first ?? "")   // "v22.1.0" → 22
    }

    /// "2.1.319 (Claude Code)" → [2, 1, 319]; [] + the reason when it cannot be read. 10 s per try (was 5 s — a cold
    /// start right after login could miss it), one retry after a timeout only when `retry` (background refresh),
    /// `nodeDir` first on PATH (npm installs need node).
    static func claudeVersion(_ claude: String, nodeDir: String?, retry: Bool) -> (version: [Int], failure: String?) {
        var env = ProcessInfo.processInfo.environment
        let base = env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
        if let nodeDir { env["PATH"] = nodeDir + ":" + base }
        env["NED_CHILD"] = "1"
        var why = ""
        for attempt in 1...(retry ? 2 : 1) {
            let r = runDetailed(claude, ["--version"], timeout: 10, env: env)
            let v = parseClaudeVersion(r.out)
            if !v.isEmpty { return (v, nil) }
            why = r.timedOut ? "timeout after 10s" : r.launchError ?? "exit \(r.status), output \(r.out.isEmpty && r.err.isEmpty ? "empty" : "\"\((r.out + r.err).trimmingCharacters(in: .whitespacesAndNewlines).prefix(120))\"")"
            if !r.timedOut { break }
            if retry && attempt == 1 { why += " (retrying)" }
        }
        return ([], why)
    }

    /// "2.1.319 (Claude Code)" → [2, 1, 319]; [] when the first token is not a dotted version.
    static func parseClaudeVersion(_ out: String) -> [Int] {
        let token = out.split(whereSeparator: { $0 == " " || $0 == "\n" }).first ?? ""
        let parts = token.split(separator: ".").compactMap { Int($0) }
        return parts.count >= 2 ? parts : []
    }

    /// bin dir of nvm's default node (`~/.nvm/alias/default`: "22.23.4", "v22", "22" → newest matching install);
    /// nil for aliases like "node" / "lts/*" (fallbackDirs then offers the newest install).
    static func nvmDefaultDir() -> String? {
        let nvm = NSHomeDirectory() + "/.nvm"
        guard let raw = try? String(contentsOfFile: nvm + "/alias/default", encoding: .utf8) else { return nil }
        var want = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if !want.hasPrefix("v") { want = "v" + want }
        guard want.dropFirst().first?.isNumber == true else { return nil }
        let versions = ((try? FileManager.default.contentsOfDirectory(atPath: nvm + "/versions/node")) ?? [])
            .filter { $0 == want || $0.hasPrefix(want + ".") }
            .sorted { $0.compare($1, options: .numeric) == .orderedDescending }
        return versions.first.map { "\(nvm)/versions/node/\($0)/bin" }
    }

    static func fallbackDirs() -> [String] {
        let h = NSHomeDirectory()
        var dirs = ["/opt/homebrew/bin", "/usr/local/bin"]
        let nvm = h + "/.nvm/versions/node"
        let versions = ((try? FileManager.default.contentsOfDirectory(atPath: nvm)) ?? [])
            .sorted { $0.compare($1, options: .numeric) == .orderedDescending }
        dirs += versions.map { "\(nvm)/\($0)/bin" }
        dirs += [h + "/.local/bin", h + "/.claude/local"]
        return dirs
    }

    private static func isExec(_ p: String) -> Bool { FileManager.default.isExecutableFile(atPath: p) }

    /// Runs `/bin/zsh <flags> <script>`; returns the absolute, executable paths it printed.
    private static func loginShell(_ flags: String, _ script: String) -> [String] {
        run("/bin/zsh", [flags, script], timeout: 8)
            .split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { $0.hasPrefix("/") && isExec($0) }
    }

    /// stdout of a short-lived command, "" on failure or timeout.
    private static func run(_ exe: String, _ args: [String], timeout: TimeInterval) -> String {
        let r = runDetailed(exe, args, timeout: timeout, env: nil)
        return r.timedOut ? "" : r.out
    }

    struct RunResult { var out = ""; var err = ""; var status: Int32 = -1; var timedOut = false; var launchError: String? }

    /// A short-lived command with stdout, stderr, exit status and whether it timed out (for logging why a check failed).
    private static func runDetailed(_ exe: String, _ args: [String], timeout: TimeInterval, env: [String: String]?) -> RunResult {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: exe)
        p.arguments = args
        if let env { p.environment = env }
        let out = Pipe(), err = Pipe()
        p.standardOutput = out
        p.standardError = err
        p.standardInput = FileHandle.nullDevice
        do { try p.run() } catch { return RunResult(launchError: "launch failed: \(error.localizedDescription)") }
        // Our copies of the write ends: closed so EOF comes when the child (and its children) are done.
        try? out.fileHandleForWriting.close()
        try? err.fileHandleForWriting.close()
        // Drain both pipes while it runs (a full pipe would block the child until the timeout). The readers hand
        // their data over through a lock — this thread may give up on them (timeout / lingering grandchildren).
        let data = LockedBox((out: Data(), err: Data()))
        let g = DispatchGroup()
        g.enter(); DispatchQueue.global().async { let d = out.fileHandleForReading.readDataToEndOfFile(); data.update { $0.out = d }; g.leave() }
        g.enter(); DispatchQueue.global().async { let d = err.fileHandleForReading.readDataToEndOfFile(); data.update { $0.err = d }; g.leave() }
        let done = DispatchSemaphore(value: 0)
        DispatchQueue.global().async { p.waitUntilExit(); done.signal() }
        let closeReaders = { try? out.fileHandleForReading.close(); try? err.fileHandleForReading.close() }
        if done.wait(timeout: .now() + timeout) == .timedOut {
            p.terminate()
            // Grandchildren can keep the pipes open: don't leave the readers (and the fds) behind.
            if g.wait(timeout: .now() + 1) == .timedOut { closeReaders() }
            return RunResult(timedOut: true)
        }
        // Grandchildren may hold the pipes open after the exit: don't wait for EOF more than a moment.
        if g.wait(timeout: .now() + 1) == .timedOut { closeReaders() }
        let got = data.value
        return RunResult(out: String(data: got.out, encoding: .utf8) ?? "", err: String(data: got.err, encoding: .utf8) ?? "", status: p.terminationStatus)
    }
}
