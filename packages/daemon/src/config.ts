import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { LINK_SERVICES, SLACK_TEAM_ID_RE, normalizeSlackTeamDomain, normalizeSlackTeamId, type LinkService } from "./links.js";
import type { NotifyMode } from "./notify.js";
import { CONFIG_PATH, localDay } from "./paths.js";

export interface NedConfig {
  /** Minutes between heartbeats. */
  heartbeat_minutes: number;
  /** Minimum minutes between two LLM-backed signal checks when no session events arrived. */
  signal_check_minutes: number;
  /**
   * Automatic heartbeats skip the claude call when nothing they judge from changed since the last one that ran (source list
   * signatures, calendar 2h window, unraised thread replies, session news) — src/scheduler.ts. Daily briefing / manual runs never skip.
   */
  heartbeat_skip_unchanged: boolean;
  /** Local time "HH:MM" for the daily briefing. */
  briefing_time: string;
  /** Quiet hours: no notifications (heartbeats still run). */
  quiet_hours: { start: string; end: string } | null;
  /** What automatic work does during quiet_hours: normal, slow (every interval × slow_factor) or pause. Manual runs are never affected. */
  quiet_schedule: QuietSchedule;
  /** Idle auto-slowdown: no user activity for after_minutes AND the last unchanged_runs automatic refreshes all unchanged. */
  idle_schedule: IdleSchedule;
  /** Which work-signal sources Ned may consult. */
  sources: { gmail: boolean; slack: boolean; jira: boolean; github: boolean; sentry: boolean; calendar: boolean };
  /** Voice + theme + mark set (prompts/personas/<id>.md, dashboard data-persona). Features/data don't change. */
  persona: PersonaId;
  /** Tracking exclusions: items in these Slack channels / Jira projects are never queried or reported. */
  filters: NedFilters;
  /** Dashboard port. */
  port: number;
  /** Extra args for `claude -p`. */
  claude_model: string | null;
  claude_max_turns: number;
  /** A session with no events for this many minutes is considered gone. */
  session_stale_minutes: number;
  /** Minutes between agenda (calendar/jira/github) refreshes for the dashboard HOME tab. */
  agenda_refresh_minutes: number;
  /** Per-source auto-refresh interval (minutes, 1..1440); null = agenda_refresh_minutes. */
  agenda_source_minutes: AgendaSourceMinutes;
  /** Briefing banners: `auto` = Ned.app when it spawned the daemon (`NED_NOTIFY=app`), else osascript. */
  notify: NotifyMode;
  /** What deserves a banner (read by Ned.app from state.json, and by the daemon's osascript fallback). */
  notifications: NedNotifications;
  /**
   * Outbound actions (POST /api/send). Ned is read-only except here, and only for switches that are on.
   * session_send types into a local Orca terminal (reversible) so it defaults on; the rest default off/draft-only.
   */
  actions: NedActions;
  /** Voice for reply drafts (POST /api/draft) — the USER's own voice, not the persona's. */
  reply_tone: string;
  /** Per-source reply voice (Slack / 메일 / 세션); null = reply_tone (the 기본 말투). */
  reply_tone_by_source: ReplyToneBySource;
  /** Agenda-collected Slack/mail context younger than this feeds the no-tool fast draft path; older → full (tool) path. */
  draft_context_max_age_minutes: number;
  /** Model for no-tool (fast) drafts, run with `--effort low`. Default "sonnet" (≈9s vs ≈12-15s on the default model); null = claude_model. */
  draft_fast_model: string | null;
  /** After each agenda run, pre-generate the 'normal' draft (fast path, max 6, sequential) for items that need a reply. */
  drafts_pregenerate: boolean;
  /** Agenda phase 1: max rows in mail.all[] / slack.all[] (the card's "전체" view). */
  agenda_all_limit: number;
  /** Agenda phase 2: reply-needing items per context-collection `claude -p` (narrow tools, ≤6 turns). */
  agenda_context_batch: number;
  /** Agenda phase 2: followed Slack threads re-read (slack_read_thread) per run, at most. */
  agenda_thread_batch: number;
  /** Agenda phase 2 stops (and won't start) once today's total `claude -p` spend (~/.ned/costs.json) reaches this. */
  agenda_daily_budget_usd: number;
  /** Model for every agenda `claude -p` (phase-1 per-source lists, phase-2 context batches); null = claude_model. */
  agenda_light_model: string | null;
  /** Dashboard home: source card order + width (1 = half row, 2 = full row) — Settings → 홈 카드 배치. */
  dashboard: NedDashboard;
  /** Ned 채팅 (POST /api/chat) runs even when today's spend ≥ agenda_daily_budget_usd. Default false: 429 over budget. */
  chat_ignore_budget: boolean;
  /** Ned 대화창 (Ned Net) 읽기 범위 — chat.read_paths: Read/Glob/Grep 가 볼 수 있는 로컬 폴더. src/chat-guard-policy.ts. */
  chat: NedChat;
  /** Obsidian 아카이브: the daemon writes a daily report + 정리 결과물 notes into a vault (no claude call). src/archive.ts. */
  archive: NedArchive;
  /** 수집 이력 (src/history.ts): what agenda collected, kept per source; Slack·메일 cards / patrol / drafts read their display window from it. */
  history: NedHistory;
  /** 데스크톱 펫 (Ned.app): shown or not, and which message kinds pop a bubble — 설정 → 외형 → 데스크톱 펫. */
  pet: NedPet;
  /** 자동 업데이트 (src/self-update.ts): periodic update check + opt-in self-install. 설정 → 앱 → 업데이트. */
  updates: NedUpdates;
  /** 맡긴 일 (≤5): the patrol rates each active one (on_track / watch / blocked) into state.json `responsibilities`. 설정 → 맡긴 일. */
  responsibilities: Responsibility[];
}

// ---------- 맡긴 일 (responsibilities) ----------
/** Where a responsibility looks: agenda sources + the agent-session list. Omitted / empty = all of them. */
export const RESP_SOURCES = ["slack", "mail", "jira", "github", "calendar", "sessions"] as const;
export type RespSource = (typeof RESP_SOURCES)[number];
export interface Responsibility {
  /** Stable key (state.json, the model's answer): `[a-z0-9-]`, ≤ 48. Generated (slug of the title + short random) when missing. */
  id: string;
  /** ≤ 60 chars, one line. A responsibility without a title is dropped. */
  title: string;
  /** What to look after, in plain words (≤ 300 chars). */
  goal: string;
  sources?: RespSource[];
  /** Hints for matching agenda rows (≤ 10, each ≤ 40 chars). */
  keywords?: string[];
  /** Last day (local, inclusive) it is patrolled; after that it shows as 끝남 and is left out (never deleted). */
  until?: string;
  enabled: boolean;
}
export const RESPONSIBILITIES_MAX = 5;
export const RESP_TITLE_LEN = 60;
export const RESP_GOAL_LEN = 300;
export const RESP_KEYWORDS_MAX = 10;
export const RESP_KEYWORD_LEN = 40;
const RESP_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const oneLine = (v: unknown, n: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");

/** "YYYY-MM-DD" that is a real calendar date, else null. */
export function normalizeUntil(v: unknown): string | null {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v.trim())) return null;
  const s = v.trim();
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? s : null;
}

/**
 * A fresh id: ASCII slug of the title (≤ 24, "r" when it has none) + "-" + 4 base36 chars — random, or with `stable` a
 * hash of the title (loadConfig: a hand-written entry without an id must get the same id on every read, or its state.json
 * evaluation would be orphaned each time).
 */
export function responsibilityId(title: string, taken: ReadonlySet<string> = new Set(), stable = false): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/, "") || "r";
  let h = 0x811c9dc5;
  for (const ch of title) h = Math.imul(h ^ ch.codePointAt(0)!, 0x01000193) >>> 0;
  for (let i = 0; ; i++) {
    const tail = stable ? ((h + i * 7919) % 36 ** 4).toString(36).padStart(4, "0") : Math.random().toString(36).slice(2, 6).padEnd(4, "0");
    const id = `${slug}-${tail}`;
    if (!taken.has(id)) return id;
  }
}

/**
 * config.responsibilities → clean list: non-objects and title-less entries dropped; title one line ≤ 60, goal ≤ 300
 * (whitespace collapsed); sources only known ones (none left → omitted = all); keywords one line, ≤ 40 chars, deduped,
 * ≤ 10 (none → omitted); until a real "YYYY-MM-DD" else omitted; enabled boolean (default true); ids kept when valid and
 * unique, else generated (`stableIds`: from the title — see responsibilityId). At most 5 (the first ones). Not an array → [].
 */
export function normalizeResponsibilities(raw: unknown, { stableIds = false }: { stableIds?: boolean } = {}): Responsibility[] {
  if (!Array.isArray(raw)) return [];
  const out: Responsibility[] = [];
  const taken = new Set<string>();
  for (const x of raw) {
    if (out.length >= RESPONSIBILITIES_MAX) break;
    if (!x || typeof x !== "object" || Array.isArray(x)) continue;
    const r = x as Record<string, unknown>;
    const title = oneLine(r.title, RESP_TITLE_LEN);
    if (!title) continue;
    const ownId = typeof r.id === "string" ? r.id.trim() : "";
    const id = RESP_ID_RE.test(ownId) && !taken.has(ownId) ? ownId : responsibilityId(title, taken, stableIds);
    taken.add(id);
    const item: Responsibility = { id, title, goal: oneLine(r.goal, RESP_GOAL_LEN), enabled: typeof r.enabled === "boolean" ? r.enabled : true };
    const sources = Array.isArray(r.sources) ? RESP_SOURCES.filter((s) => (r.sources as unknown[]).includes(s)) : [];
    if (sources.length) item.sources = sources;
    const kwList = typeof r.keywords === "string" ? r.keywords.split(",") : Array.isArray(r.keywords) ? r.keywords : [];
    const keywords = uniq(kwList.map((k) => oneLine(k, RESP_KEYWORD_LEN)).filter(Boolean)).slice(0, RESP_KEYWORDS_MAX);
    if (keywords.length) item.keywords = keywords;
    const until = normalizeUntil(r.until);
    if (until) item.until = until;
    out.push(item);
  }
  return out;
}

/** PUT /api/config: responsibilities that would be silently cut (not a list / > 5 / a title missing) → the error, else null. */
export function responsibilitiesError(v: unknown): string | null {
  if (v === undefined) return null;
  if (!Array.isArray(v)) return "맡긴 일은 목록이어야 해";
  if (v.length > RESPONSIBILITIES_MAX) return `맡긴 일은 ${RESPONSIBILITIES_MAX}개까지야`;
  if (v.some((x) => !x || typeof x !== "object" || !oneLine((x as { title?: unknown }).title, RESP_TITLE_LEN))) return "맡긴 일마다 제목이 필요해";
  return null;
}

/** Past its `until` (local day, inclusive)? */
export const responsibilityEnded = (r: Pick<Responsibility, "until">, now = new Date()): boolean => !!r.until && r.until < localDay(now);
/** What the patrol rates: enabled and not past `until`. */
export function activeResponsibilities(cfg: Pick<NedConfig, "responsibilities">, now = new Date()): Responsibility[] {
  return (cfg.responsibilities ?? []).filter((r) => r.enabled !== false && !responsibilityEnded(r, now));
}

/** The pet's message toggles (GET /api/feed items carry one as `pet_kind`; src/feed.ts PET_KIND_OF). greeting is the app's own. */
export const PET_MESSAGE_KINDS = ["greeting", "session", "slack", "mail", "jira", "github", "sentry", "calendar", "briefing"] as const;
export type PetMessageKind = (typeof PET_MESSAGE_KINDS)[number];
export interface NedPet {
  /** Off by default: an update never puts a window on the user's screen unannounced. */
  enabled: boolean;
  /** Per kind: false = no automatic bubble for it (status colour / badge are not affected). Missing = on. */
  messages: Record<PetMessageKind, boolean>;
}
export const DEFAULT_PET: NedPet = { enabled: false, messages: Object.fromEntries(PET_MESSAGE_KINDS.map((k) => [k, true])) as Record<PetMessageKind, boolean> };
/** Merge a (partial) pet patch over `base`; non-booleans keep the base value, unknown kinds are dropped. */
export function normalizePet(raw: unknown, base: NedPet = DEFAULT_PET): NedPet {
  const r = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const m = (r.messages && typeof r.messages === "object" && !Array.isArray(r.messages) ? r.messages : {}) as Record<string, unknown>;
  const bm = base.messages ?? DEFAULT_PET.messages;
  return {
    enabled: typeof r.enabled === "boolean" ? r.enabled : base.enabled === true,
    messages: Object.fromEntries(PET_MESSAGE_KINDS.map((k) => [k, typeof m[k] === "boolean" ? m[k] : bm[k] !== false])) as Record<PetMessageKind, boolean>,
  };
}

export const HISTORY_SOURCES = ["slack", "mail", "jira", "github", "calendar"] as const;
export type HistorySource = (typeof HISTORY_SOURCES)[number];
export interface NedHistory {
  /** false = no history file is written and Slack·메일 show the latest snapshot only (the old behaviour). */
  enabled: boolean;
  /** 표시 구간: how far back the Slack·메일 cards, the patrol prompt and draft context look (1..168 h / 1..14 d). */
  display: { slack_hours: number; mail_days: number };
  /** 보관 기간 per source, whole days 0..365 (0 = don't record that source). Never below its display window. */
  keep_days: Record<HistorySource, number>;
  /** 수집 창: how far back a full Slack search (first run / every 6 h re-search / history off) looks, 1..168 h, ≥ display.slack_hours. */
  collect: { slack_hours: number };
}
export const DEFAULT_HISTORY: NedHistory = {
  enabled: true,
  display: { slack_hours: 24, mail_days: 3 },
  collect: { slack_hours: 24 },
  keep_days: { slack: 30, mail: 30, jira: 90, github: 90, calendar: 90 },
};

/**
 * Merge a (partial) history patch over `base`: enabled boolean; display clamped (slack 1..168 h, mail 1..14 d); keep_days
 * integers 0..365; collect.slack_hours 1..168 h, raised to display.slack_hours. Slack keep ≥ ceil(collect h / 24) days. A keep below its display window is raised to it (Slack: ceil(hours / 24) days) — 0 stays 0 (off).
 */
export function normalizeHistory(raw: unknown, base: NedHistory = DEFAULT_HISTORY): NedHistory {
  const r = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
  const d = obj(r.display), k = obj(r.keep_days), c = obj(r.collect);
  const bd = base.display ?? DEFAULT_HISTORY.display, bk = base.keep_days ?? DEFAULT_HISTORY.keep_days, bc = base.collect ?? DEFAULT_HISTORY.collect;
  const int = (v: unknown, min: number, max: number, fb: number) => {
    const n = Number(v);
    return v == null || v === "" || typeof v === "boolean" || !Number.isFinite(n) ? fb : Math.max(min, Math.min(max, Math.round(n)));
  };
  const display = { slack_hours: int(d.slack_hours, 1, 168, bd.slack_hours), mail_days: int(d.mail_days, 1, 14, bd.mail_days) };
  // The full Slack window never shorter than what the card shows: incremental runs floor at it, so a short one would lose
  // the stretch the daemon slept through for good.
  const collect = { slack_hours: Math.max(display.slack_hours, int(c.slack_hours, 1, 168, bc.slack_hours ?? DEFAULT_HISTORY.collect.slack_hours)) };
  const keep_days = Object.fromEntries(HISTORY_SOURCES.map((s) => [s, int(k[s], 0, 365, bk[s] ?? DEFAULT_HISTORY.keep_days[s])])) as Record<HistorySource, number>;
  const floor: Partial<Record<HistorySource, number>> = { slack: Math.ceil(collect.slack_hours / 24), mail: display.mail_days };
  for (const [s, min] of Object.entries(floor) as [HistorySource, number][]) if (keep_days[s] > 0 && keep_days[s] < min) keep_days[s] = min;
  return { enabled: typeof r.enabled === "boolean" ? r.enabled : base.enabled !== false, display, keep_days, collect };
}

export interface NedChat {
  /**
   * 대화창이 로컬 파일을 읽을 수 있는 폴더 (절대 경로 또는 "~/…", ≤ CHAT_READ_PATHS_MAX). [] = 로컬 읽기 끔.
   * 켜진 아카이브 볼트(archive.vault)는 따로 더해진다. ~/.ssh·~/.ned·~/.claude·~/Library 등은 이 안에 있어도 거부.
   */
  read_paths: string[];
}
export const CHAT_READ_PATHS_MAX = 20;
export const DEFAULT_CHAT: NedChat = { read_paths: ["~/Downloads", "~/Documents"] };

/** Merge a chat patch over `base`: read_paths = absolute or "~/" strings (trimmed, ≤ 500 chars, deduped, ≤ 20; "/" dropped). */
const foldPath = (p: string) => (process.platform === "darwin" || process.platform === "win32" ? p.toLowerCase() : p);
/**
 * A chat.read_paths entry that is not allowed → the reason, else null: relative, "/", the home folder itself or any of
 * its ancestors ("/Users") — a root that broad would open every dotfile and key. normalizeChat drops these;
 * PUT /api/config refuses them (chatReadPathsError); chat-guard-policy chatReadRoots drops them again.
 */
export function tooBroadReadPath(raw: string, home = os.homedir()): string | null {
  const s = String(raw).trim();
  const p = s === "~" ? home : s.startsWith("~/") ? path.join(home, s.slice(2)) : s;
  if (!path.isAbsolute(p)) return "절대 경로나 ~/… 만 돼";
  const r = foldPath(path.resolve(p)), h = foldPath(path.resolve(home));
  if (r === foldPath(path.parse(r).root)) return "루트(/)는 안 돼";
  if (h === r || h.startsWith(r.endsWith(path.sep) ? r : r + path.sep)) return "홈 폴더 자체나 그 위 폴더는 안 돼 — 하위 폴더(예: ~/Documents/notes)를 지정해 줘";
  return null;
}

/** PUT /api/config: the first chat.read_paths entry that is too broad / not absolute → the error, else null. */
export function chatReadPathsError(chat: unknown): string | null {
  const list = chat && typeof chat === "object" ? (chat as { read_paths?: unknown }).read_paths : undefined;
  if (!Array.isArray(list)) return null;
  for (const v of list) {
    if (typeof v !== "string" || !v.trim()) continue;
    const why = tooBroadReadPath(v);
    if (why) return `대화창 로컬 읽기 폴더 "${v.trim().slice(0, 80)}": ${why}`;
  }
  return null;
}

export function normalizeChat(raw: unknown, base: NedChat = DEFAULT_CHAT): NedChat {
  const r = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  if (!Array.isArray(r.read_paths)) return { read_paths: [...(base.read_paths ?? DEFAULT_CHAT.read_paths)] };
  const out: string[] = [];
  for (const v of r.read_paths) {
    if (typeof v !== "string") continue;
    let p = v.trim().slice(0, 500);
    if (p.length > 1) p = p.replace(/\/+$/, "");
    if (!p || p === "/" || /[\u0000-\u001f]/.test(p)) continue;
    if (!(p === "~" || p.startsWith("~/") || path.isAbsolute(p))) continue;
    if (tooBroadReadPath(p)) {
      console.warn(`[ned] chat.read_paths: "${p}" 는 너무 넓어 뺐어 — ${tooBroadReadPath(p)}`);
      continue;
    }
    if (!out.includes(p)) out.push(p);
  }
  return { read_paths: out.slice(0, CHAT_READ_PATHS_MAX) };
}

export interface NedArchive {
  enabled: boolean;
  /** Absolute vault path ("~/" expanded). Must be an existing directory outside ~/.ned and the repo (checked on save / write). */
  vault: string;
  /** Ned's folder inside the vault (relative, no ".."). */
  folder: string;
  /** Put an `![[…]]` embed of the day's report into the user's own daily note (only when that note already exists). */
  daily_embed: boolean;
  /** history = 데일리 리포트 "## 📥 들어온 것" (그날 처음 본 수집 이력 항목, src/history.ts). */
  include: { briefings: boolean; updates: boolean; actions: boolean; outputs: boolean; sessions: boolean; history: boolean };
}
export const DEFAULT_ARCHIVE: NedArchive = {
  enabled: false,
  vault: "",
  folder: "Ned",
  daily_embed: false,
  include: { briefings: true, updates: true, actions: true, outputs: true, sessions: false, history: true },
};

/** "Ned/", "/a//b/" → "Ned", "a/b"; "..", absolute-looking or control characters → `fallback`. Max 120 chars. */
export function normalizeArchiveFolder(v: unknown, fallback = DEFAULT_ARCHIVE.folder): string {
  if (typeof v !== "string") return fallback;
  const segs = v.replace(/\\/g, "/").split("/").map((s) => s.trim()).filter((s) => s && s !== ".");
  if (!segs.length) return DEFAULT_ARCHIVE.folder;
  if (segs.some((s) => s === ".." || s.startsWith(".") || /[\u0000-\u001f:]/.test(s))) return fallback;
  const out = segs.join("/");
  return out.length <= 120 ? out : fallback;
}

/** Merge a (partial) archive patch over `base`; vault is trimmed and "~/" expanded (existence is checked elsewhere). */
export function normalizeArchive(raw: unknown, base: NedArchive = DEFAULT_ARCHIVE): NedArchive {
  const r = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
  const inc = (r.include && typeof r.include === "object" && !Array.isArray(r.include) ? r.include : {}) as Record<string, unknown>;
  const bi = base.include ?? DEFAULT_ARCHIVE.include;
  let vault = base.vault ?? "";
  if (typeof r.vault === "string") {
    vault = r.vault.trim();
    if (vault === "~" || vault.startsWith("~/")) vault = path.join(os.homedir(), vault.slice(1));
    if (vault.length > 1 && /[\\/]$/.test(vault)) vault = vault.replace(/[\\/]+$/, "");
  } else if (r.vault === null) vault = "";
  return {
    enabled: bool(r.enabled, base.enabled),
    vault,
    folder: "folder" in r ? normalizeArchiveFolder(r.folder, base.folder) : base.folder,
    daily_embed: bool(r.daily_embed, base.daily_embed),
    include: { briefings: bool(inc.briefings, bi.briefings), updates: bool(inc.updates, bi.updates), actions: bool(inc.actions, bi.actions), outputs: bool(inc.outputs, bi.outputs), sessions: bool(inc.sessions, bi.sessions), history: bool(inc.history, bi.history ?? true) },
  };
}

export interface NedUpdates {
  /** Look for a new plugin version every `check_hours` (GET /api/update-check's check) and notify once per version. */
  auto_check: boolean;
  /** Hours between automatic checks (≥ 1). */
  check_hours: number;
  /** Install a found update by itself while quiet / idle and no session is running or waiting (scripts/self-update.sh). */
  auto_install: boolean;
}
export const DEFAULT_UPDATES: NedUpdates = { auto_check: true, check_hours: 24, auto_install: false };

/** Merge a (partial) updates patch over `base`: booleans only as booleans, check_hours a finite number clamped to [1, 720]. */
export function normalizeUpdates(raw: unknown, base: NedUpdates = DEFAULT_UPDATES): NedUpdates {
  const r = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
  const n = Number(r.check_hours);
  const hours = r.check_hours == null || r.check_hours === "" || !Number.isFinite(n) ? base.check_hours : Math.max(1, Math.min(720, n));
  return { auto_check: bool(r.auto_check, base.auto_check), check_hours: hours, auto_install: bool(r.auto_install, base.auto_install) };
}

export const DASHBOARD_CARDS = ["slack", "mail", "jira", "github"] as const;
export type DashboardCard = (typeof DASHBOARD_CARDS)[number];
/** A 팔로업 channel's own home card: `watch:<channel>` (channel as in filters.slack.watch_channels, no "#"). */
export const WATCH_PREFIX = "watch:";
export type WatchCardId = `watch:${string}`;
/** Any source card: the four fixed ones + one per followed channel. */
export type DashboardCardId = DashboardCard | WatchCardId;
/** Home panels on the free grid (≥1100px): 일정, the four source cards, 할 일 (+ watch cards, see WatchCardId). */
export const DASHBOARD_PANELS = ["cal", "slack", "mail", "jira", "github", "todo"] as const;
export type DashboardPanel = (typeof DASHBOARD_PANELS)[number];
/** A panel's cell on the 12-column grid: x/w in columns, y/h in row units. */
export interface PanelRect { x: number; y: number; w: number; h: number }
export const LAYOUT_COLS = 12;
/** Smallest size a panel may be resized to (columns × rows). */
export const PANEL_MIN: Record<DashboardPanel, { w: number; h: number }> = { cal: { w: 2, h: 4 }, todo: { w: 2, h: 3 }, slack: { w: 2, h: 2 }, mail: { w: 2, h: 2 }, jira: { w: 2, h: 2 }, github: { w: 2, h: 2 } };
export const WATCH_MIN = { w: 2, h: 2 };
export interface NedDashboard {
  /** Fixed cards first-class; `watch:<ch>` ids only for channels currently followed (watchChannels). */
  card_order: DashboardCardId[];
  card_span: Partial<Record<DashboardCardId, 1 | 2>> & Record<DashboardCard, 1 | 2>;
  /** Free-grid layout (drag / resize on home). null = not set yet: the dashboard derives it once from order/span and saves. */
  layout: Partial<Record<DashboardPanel | WatchCardId, PanelRect>> | null;
  /** Home layout editing off (no drag / resize). */
  locked: boolean;
  /** 팔로업 channels as their own home cards (true) or folded into the Slack card (false). */
  watch_cards: boolean;
  /** Dashboard colour theme → <html data-theme>: "system" follows the OS (prefers-color-scheme), light / dark force it. */
  theme: DashboardTheme;
  /** 링크를 앱으로 열기 (src/links.ts, public/app/features/openlink.js): Slack · Figma · Notion web links open in their app. */
  open_links_in_app: boolean;
  /** Per service, only while open_links_in_app is on. */
  open_links_in_app_by_service: Record<LinkService, boolean>;
  /** Slack workspace id ("T…", SLACK_TEAM_ID_RE) for slack:// deep links (src/links.ts). "" = Slack links stay on the web. */
  slack_team_id: string;
  /** "<name>" of <name>.slack.com (SLACK_TEAM_DOMAIN_RE, lower-case). Set → only that workspace's links open in the app; "" = every *.slack.com. */
  slack_team_domain: string;
  /** 세션에 답하기: the quick-reply buttons on a waiting session (dashboard session rows + the desktop pet's bubble). */
  session_quick_replies: string[];
}
/** 세션 빠른 답 버튼: at most 5, each 1–20 chars (one line). */
export const QUICK_REPLIES_MAX = 5;
export const QUICK_REPLY_LEN = 20;
export const DEFAULT_QUICK_REPLIES = ["ㄱㄱ", "승인", "계속"];
/**
 * dashboard.session_quick_replies: absent keeps `base`'s; an array (or a comma-separated string) → trimmed, one line,
 * empty / duplicate dropped, each ≤ 20 chars, at most 5. [] is allowed (no quick buttons — the input stays).
 * PUT /api/config rejects an over-long / too many list with a 400 first (quickRepliesError).
 */
export function normalizeQuickReplies(v: unknown, base: readonly string[] = DEFAULT_QUICK_REPLIES): string[] {
  if (v === undefined) return [...base];
  const xs = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : null;
  if (!xs) return [...base];
  const out: string[] = [];
  for (const x of xs) {
    if (typeof x !== "string") continue;
    const t = x.replace(/\s+/g, " ").trim();
    if (!t || out.includes(t)) continue;
    out.push(t.slice(0, QUICK_REPLY_LEN));
    if (out.length >= QUICK_REPLIES_MAX) break;
  }
  return out;
}
/** PUT /api/config: dashboard.session_quick_replies that would be cut (> 5 buttons / a button > 20 chars / not a list) → the error, else null. */
export function quickRepliesError(dashboard: unknown): string | null {
  const v = dashboard && typeof dashboard === "object" ? (dashboard as { session_quick_replies?: unknown }).session_quick_replies : undefined;
  if (v === undefined) return null;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) return "세션 빠른 답은 문자열 목록이어야 해";
  const xs = v.map((x: string) => x.replace(/\s+/g, " ").trim()).filter(Boolean);
  if (xs.length > QUICK_REPLIES_MAX) return `세션 빠른 답은 ${QUICK_REPLIES_MAX}개까지야`;
  const long = xs.find((x) => x.length > QUICK_REPLY_LEN);
  return long ? `세션 빠른 답은 버튼마다 ${QUICK_REPLY_LEN}자까지야 — "${long.slice(0, 30)}"` : null;
}
export const DEFAULT_OPEN_LINKS_BY_SERVICE: Record<LinkService, boolean> = { slack: true, figma: true, notion: true };
export const DASHBOARD_THEMES = ["system", "light", "dark"] as const;
export type DashboardTheme = (typeof DASHBOARD_THEMES)[number];
/** "system" | "light" | "dark"; anything else → "system". */
export const normalizeTheme = (v: unknown): DashboardTheme => (DASHBOARD_THEMES.includes(v as DashboardTheme) ? (v as DashboardTheme) : "system");
/** Slack first (most real-time), mail + Jira side by side, then GitHub. */
export const DEFAULT_DASHBOARD: NedDashboard = { card_order: ["slack", "mail", "jira", "github"], card_span: { slack: 2, mail: 1, jira: 1, github: 2 }, layout: null, locked: false, watch_cards: true, theme: "system", open_links_in_app: true, open_links_in_app_by_service: DEFAULT_OPEN_LINKS_BY_SERVICE, slack_team_id: "", slack_team_domain: "", session_quick_replies: DEFAULT_QUICK_REPLIES };
export const watchCardId = (channel: string): WatchCardId => `${WATCH_PREFIX}${channel}`;
/** What DEFAULT_DASHBOARD's order/span become on the free grid: 일정 3 | cards 6 | 할 일 3, 12 rows tall. */
export const DEFAULT_LAYOUT: Record<DashboardPanel, PanelRect> = {
  cal: { x: 0, y: 0, w: 3, h: 12 },
  slack: { x: 3, y: 0, w: 6, h: 4 },
  mail: { x: 3, y: 4, w: 3, h: 4 },
  jira: { x: 6, y: 4, w: 3, h: 4 },
  github: { x: 3, y: 8, w: 6, h: 4 },
  todo: { x: 9, y: 0, w: 3, h: 12 },
};

/**
 * `watch:<channel>` → the canonical id for a channel in `watch` (case-insensitive, "#" tolerated), else null.
 * Unknown / unfollowed channels have no card, so their ids are dropped.
 */
export function watchIdIn(id: unknown, watch: readonly string[]): WatchCardId | null {
  if (typeof id !== "string" || !id.startsWith(WATCH_PREFIX)) return null;
  const want = id.slice(WATCH_PREFIX.length).replace(/^#+/, "").toLowerCase();
  const ch = want ? watch.find((c) => c.toLowerCase() === want) : undefined;
  return ch ? watchCardId(ch) : null;
}

/** Known panels (+ `watch:` ids for channels in `watch`), integer cells clamped into the grid (min size per panel, h ≤ 48, y ≤ 500); nothing valid → null. */
export function normalizeLayout(raw: unknown, watch: readonly string[] = []): NedDashboard["layout"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: NonNullable<NedDashboard["layout"]> = {};
  const put = (id: DashboardPanel | WatchCardId, v: unknown, m: { w: number; h: number }) => {
    if (!v || typeof v !== "object") return;
    const n = (k: keyof PanelRect) => Number((v as Record<string, unknown>)[k]);
    if (!(["x", "y", "w", "h"] as const).every((k) => Number.isFinite(n(k)))) return;
    const w = Math.max(m.w, Math.min(LAYOUT_COLS, Math.trunc(n("w"))));
    const h = Math.max(m.h, Math.min(48, Math.trunc(n("h"))));
    out[id] = { x: Math.max(0, Math.min(LAYOUT_COLS - w, Math.trunc(n("x")))), y: Math.max(0, Math.min(500, Math.trunc(n("y")))), w, h };
  };
  for (const id of DASHBOARD_PANELS) put(id, (raw as Record<string, unknown>)[id], PANEL_MIN[id]);
  for (const [k, v] of Object.entries(raw)) {
    const id = watchIdIn(k, watch);
    if (id && !out[id]) put(id, v, WATCH_MIN);
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Known card ids only, each once; missing fixed ones keep `base`'s relative order at the end, then any followed channel
 * (`watch`, = watchChannels(filters)) that has no `watch:<ch>` id yet. `watch:` ids for channels not in `watch` are dropped
 * (also from `base`, so removing a channel in settings removes its card). Spans are 1 | 2, else `base`'s (watch cards: 1).
 * layout: absent keeps `base`'s, null / junk clears it (→ re-derived by the dashboard); locked / watch_cards: boolean, else `base`'s.
 * theme: absent keeps `base`'s (partial PUTs such as the home lock don't reset it); any other value → "system".
 * open_links_in_app / open_links_in_app_by_service.<svc>: booleans, else `base`'s (default on).
 * slack_team_id: absent keeps `base`'s; "" / null clears; "t0abc123" → "T0ABC123"; anything else not a team id keeps `base`'s
 * (PUT /api/config rejects it first with a 400 — slackTeamIdError).
 * slack_team_domain: same rules (normalizeSlackTeamDomain: lower-cased, scheme / .slack.com stripped; 400 — slackTeamDomainError).
 * session_quick_replies: normalizeQuickReplies (absent keeps `base`'s; 400 — quickRepliesError).
 */
export function normalizeDashboard(raw: unknown, base: NedDashboard = DEFAULT_DASHBOARD, watch: readonly string[] = []): NedDashboard {
  const r = (raw && typeof raw === "object" ? raw : {}) as { card_order?: unknown; card_span?: unknown; layout?: unknown; locked?: unknown; watch_cards?: unknown; theme?: unknown; open_links_in_app?: unknown; open_links_in_app_by_service?: unknown; slack_team_id?: unknown; slack_team_domain?: unknown; session_quick_replies?: unknown };
  const isCard = (v: unknown): v is DashboardCard => DASHBOARD_CARDS.includes(v as DashboardCard);
  const cardId = (v: unknown): DashboardCardId | null => (isCard(v) ? v : watchIdIn(v, watch));
  const ids = (xs: readonly unknown[]) => [...new Set(xs.map(cardId).filter((x): x is DashboardCardId => x !== null))];
  const order = ids(Array.isArray(r.card_order) ? r.card_order : base.card_order);
  for (const id of [...base.card_order, ...DASHBOARD_CARDS]) if (isCard(id) && !order.includes(id)) order.push(id);
  for (const id of ids([...base.card_order, ...watch.map(watchCardId)])) if (!order.includes(id)) order.push(id);
  const spans = (r.card_span && typeof r.card_span === "object" ? r.card_span : {}) as Record<string, unknown>;
  const baseSpans = Object.fromEntries(Object.entries(base.card_span ?? {}).map(([k, v]) => [cardId(k) ?? "", v]));
  const spanOf = (id: DashboardCardId): 1 | 2 => {
    const own = Object.entries(spans).find(([k]) => cardId(k) === id)?.[1];
    if (Number(own) === 1 || Number(own) === 2) return Number(own) as 1 | 2;
    const b = baseSpans[id];
    return b === 1 || b === 2 ? b : isCard(id) ? DEFAULT_DASHBOARD.card_span[id] : 1;
  };
  const card_span = Object.fromEntries(order.map((id) => [id, spanOf(id)])) as NedDashboard["card_span"];
  const layout = r.layout === undefined ? normalizeLayout(base.layout, watch) : normalizeLayout(r.layout, watch);
  const locked = typeof r.locked === "boolean" ? r.locked : base.locked === true;
  const watch_cards = typeof r.watch_cards === "boolean" ? r.watch_cards : base.watch_cards !== false;
  const theme = normalizeTheme(r.theme === undefined ? base.theme : r.theme);
  const baseTeam = normalizeSlackTeamId(base.slack_team_id);
  const slack_team_id = r.slack_team_id === undefined ? baseTeam : normalizeSlackTeamId(r.slack_team_id, baseTeam);
  const open_links_in_app = typeof r.open_links_in_app === "boolean" ? r.open_links_in_app : base.open_links_in_app !== false;
  const svcRaw = (r.open_links_in_app_by_service && typeof r.open_links_in_app_by_service === "object" && !Array.isArray(r.open_links_in_app_by_service) ? r.open_links_in_app_by_service : {}) as Record<string, unknown>;
  const open_links_in_app_by_service = Object.fromEntries(LINK_SERVICES.map((s) => [s, typeof svcRaw[s] === "boolean" ? svcRaw[s] : base.open_links_in_app_by_service?.[s] !== false])) as Record<LinkService, boolean>;
  const baseDomain = normalizeSlackTeamDomain(base.slack_team_domain);
  const slack_team_domain = r.slack_team_domain === undefined ? baseDomain : normalizeSlackTeamDomain(r.slack_team_domain, baseDomain);
  const session_quick_replies = normalizeQuickReplies(r.session_quick_replies, normalizeQuickReplies(base.session_quick_replies));
  return { card_order: order, card_span, layout, locked, watch_cards, theme, open_links_in_app, open_links_in_app_by_service, slack_team_id, slack_team_domain, session_quick_replies };
}

/** PUT /api/config: a non-empty dashboard.slack_team_domain that isn't a workspace subdomain → the error to show, else null. */
export function slackTeamDomainError(dashboard: unknown): string | null {
  const v = dashboard && typeof dashboard === "object" ? (dashboard as { slack_team_domain?: unknown }).slack_team_domain : undefined;
  if (v === undefined || v === null || (typeof v === "string" && !v.trim())) return null;
  return typeof v === "string" && normalizeSlackTeamDomain(v, "\0") !== "\0" ? null : "Slack 워크스페이스 주소는 <이름>.slack.com 의 <이름>(영문 소문자·숫자·-)만 돼 — 예: acme";
}

/** PUT /api/config: a non-empty dashboard.slack_team_id that isn't a team id → the error to show, else null. */
export function slackTeamIdError(dashboard: unknown): string | null {
  const v = dashboard && typeof dashboard === "object" ? (dashboard as { slack_team_id?: unknown }).slack_team_id : undefined;
  if (v === undefined || v === null || (typeof v === "string" && !v.trim())) return null;
  return typeof v === "string" && SLACK_TEAM_ID_RE.test(v.trim().toUpperCase()) ? null : "Slack 팀 ID 는 T 로 시작하는 영문 대문자·숫자(7자 이상)야 — 예: T0ABC1234";
}

export interface NedActions {
  slack_send: boolean;
  gmail_draft: boolean;
  gmail_send: boolean;
  /** 메일 확인 완료(체크) 시 Gmail 에서도 읽음 표시(UNREAD 라벨 제거). Off = 확인 완료만 (Ned 안에서만). Default off. */
  gmail_mark_read: boolean;
  session_send: boolean;
  /** Wave 2 (all default off): Jira comment, Jira status transition, GitHub PR review/comment, Calendar RSVP. */
  jira_comment: boolean;
  jira_transition: boolean;
  github_review: boolean;
  calendar_rsvp: boolean;
  /** New Google Calendar event from the 일정 card (POST /api/calendar/events). Default off. */
  calendar_create: boolean;
  /**
   * Ned Net 대화창 may PROPOSE writes (a ```ned-action block → 확인 카드). The model itself stays read-only; the card runs
   * the existing endpoints with origin "chat", and each kind still needs its own switch above. Default off.
   */
  chat_write: boolean;
  /** Ned 대화창이 제안한 새 에이전트 세션(Orca 워크트리 + claude + 첫 프롬프트)을 확인 후 시작 (POST /api/sessions/create). Default off. */
  chat_session_create: boolean;
  /**
   * 대화창 하루 전송 상한: origin "chat" 으로 오늘(로컬 자정부터) 실제로 보낸(ok) 쓰기가 이 수에 닿으면 /api/send ·
   * /api/calendar/events · /api/todos (origin chat) 가 429. 0 = 무제한. 0..CHAT_DAILY_LIMIT_MAX, default 20.
   */
  chat_write_daily_limit: number;
  /**
   * 보내기 규칙 (≤ SEND_RULES_MAX, top-down, first match wins): per target allow / confirm (the server holds the send
   * until the user confirms — 409 + confirm_token) / block (403). A switch above that is off still refuses first.
   * See src/send-rules.ts.
   */
  rules: SendRule[];
  /** Company mail domains (lower-case, no "@"): a recipient address outside them is "external". [] → external rules match nothing. */
  internal_domains: string[];
  /** 보내기 전 자동 검토: "warn" runs a 1-turn no-tool claude over the draft just before sending; issues → the same confirm step. */
  review: SendReviewMode;
}

/** The on/off switches of config.actions (everything but rules / internal_domains / review). */
export type ActionSwitch = Exclude<keyof NedActions, "rules" | "internal_domains" | "review" | "chat_write_daily_limit">;

export const CHAT_DAILY_LIMIT_MAX = 200;
export const CHAT_DAILY_LIMIT_DEFAULT = 20;
const isDailyLimit = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= CHAT_DAILY_LIMIT_MAX;
/** actions.chat_write_daily_limit: an integer 0..200 (0 = 무제한), else `fallback`. */
export const normalizeChatDailyLimit = (v: unknown, fallback = CHAT_DAILY_LIMIT_DEFAULT): number => (isDailyLimit(v) ? v : isDailyLimit(fallback) ? fallback : CHAT_DAILY_LIMIT_DEFAULT);
/** PUT /api/config: a chat_write_daily_limit that is not an integer 0..200 → the error, else null. */
export function chatDailyLimitError(actions: unknown): string | null {
  const v = actions && typeof actions === "object" ? (actions as { chat_write_daily_limit?: unknown }).chat_write_daily_limit : undefined;
  if (v === undefined || isDailyLimit(v)) return null;
  return `대화창 하루 전송 상한(actions.chat_write_daily_limit)은 0~${CHAT_DAILY_LIMIT_MAX} 정수야 (0 = 무제한)`;
}

// ---------- 보내기 규칙 (actions.rules / internal_domains / review) ----------
export const RULE_SOURCES = ["slack", "mail", "jira", "github", "calendar", "session", "*"] as const;
export type RuleSource = (typeof RULE_SOURCES)[number];
export const RULE_EFFECTS = ["allow", "confirm", "block"] as const;
export type RuleEffect = (typeof RULE_EFFECTS)[number];
export interface SendRule {
  source: RuleSource;
  /** Case-insensitive, `*` wildcard only. Absent = every target of `source`. */
  target?: string;
  /** true = only recipients outside internal_domains; false = only inside. Absent = either. */
  external?: boolean;
  effect: RuleEffect;
  /** Shown to the user as the reason (block → the 403 message, confirm → the confirm step). */
  note?: string;
}
export const SEND_RULES_MAX = 30;
export const RULE_NOTE_MAX = 120;
export const RULE_TARGET_MAX = 200;
export const INTERNAL_DOMAINS_MAX = 20;
export const SEND_REVIEW_MODES = ["off", "warn"] as const;
export type SendReviewMode = (typeof SEND_REVIEW_MODES)[number];

/** One rule, or null when it is not a usable rule (unknown source / effect). Text fields are trimmed and cut. */
export function normalizeSendRule(raw: unknown): SendRule | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const source = String(r.source ?? "").trim().toLowerCase() as RuleSource;
  const effect = String(r.effect ?? "").trim().toLowerCase() as RuleEffect;
  if (!RULE_SOURCES.includes(source) || !RULE_EFFECTS.includes(effect)) return null;
  const target = typeof r.target === "string" ? r.target.replace(/\s+/g, " ").trim().slice(0, RULE_TARGET_MAX) : "";
  const note = typeof r.note === "string" ? r.note.replace(/\s+/g, " ").trim().slice(0, RULE_NOTE_MAX) : "";
  return { source, ...(target ? { target } : {}), ...(typeof r.external === "boolean" ? { external: r.external } : {}), effect, ...(note ? { note } : {}) };
}

/** actions.rules → usable rules in order, at most SEND_RULES_MAX (junk entries dropped). */
export function normalizeSendRules(raw: unknown): SendRule[] {
  return Array.isArray(raw) ? raw.map(normalizeSendRule).filter((r): r is SendRule => !!r).slice(0, SEND_RULES_MAX) : [];
}

/** PUT /api/config: actions.rules that would be silently changed (not a list / > 30 / a bad entry) → the error, else null. */
export function sendRulesError(actions: unknown): string | null {
  const v = actions && typeof actions === "object" ? (actions as { rules?: unknown }).rules : undefined;
  if (v === undefined) return null;
  if (!Array.isArray(v)) return "보내기 규칙(actions.rules)은 목록이어야 해";
  if (v.length > SEND_RULES_MAX) return `보내기 규칙은 ${SEND_RULES_MAX}개까지야`;
  const i = v.findIndex((r) => !normalizeSendRule(r));
  if (i >= 0) return `보내기 규칙 ${i + 1}: source 는 ${RULE_SOURCES.join(" | ")}, effect 는 ${RULE_EFFECTS.join(" | ")} 중 하나여야 해`;
  const long = v.findIndex((r) => typeof (r as SendRule).note === "string" && (r as SendRule).note!.trim().length > RULE_NOTE_MAX);
  if (long >= 0) return `보내기 규칙 ${long + 1}: 메모는 ${RULE_NOTE_MAX}자까지야`;
  return null;
}

/** "@Acme.com, corp.acme.com" / ["acme.com"] → ["acme.com", "corp.acme.com"] (lower, "@" dropped, junk out, deduped, ≤ 20). */
export function normalizeInternalDomains(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  const out = list
    .map((d) => (typeof d === "string" ? d.trim().toLowerCase().replace(/^@+/, "") : ""))
    .filter((d) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(d));
  return [...new Set(out)].slice(0, INTERNAL_DOMAINS_MAX);
}

export const normalizeSendReview = (v: unknown, fallback: SendReviewMode = "off"): SendReviewMode => (SEND_REVIEW_MODES.includes(v as SendReviewMode) ? (v as SendReviewMode) : fallback);

export const DEFAULT_ACTIONS: NedActions = {
  slack_send: false,
  gmail_draft: true,
  gmail_send: false,
  gmail_mark_read: false,
  session_send: true,
  jira_comment: false,
  jira_transition: false,
  github_review: false,
  calendar_rsvp: false,
  calendar_create: false,
  chat_write: false,
  chat_session_create: false,
  chat_write_daily_limit: CHAT_DAILY_LIMIT_DEFAULT,
  rules: [],
  internal_domains: [],
  review: "off",
};
export const DEFAULT_REPLY_TONE = "간결하고 정중한 존댓말, 핵심 먼저";

export const ACTION_SWITCHES = (Object.keys(DEFAULT_ACTIONS) as (keyof NedActions)[]).filter((k): k is ActionSwitch => typeof DEFAULT_ACTIONS[k] === "boolean");

/** Merge a (partial) actions patch over `base`: switches take real booleans only; rules / internal_domains / review are normalized (absent → base). */
export function normalizeActions(raw: unknown, base: NedActions = DEFAULT_ACTIONS): NedActions {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const switches = Object.fromEntries(ACTION_SWITCHES.map((k) => [k, typeof r[k] === "boolean" ? (r[k] as boolean) : base[k]])) as Record<ActionSwitch, boolean>;
  return {
    ...switches,
    chat_write_daily_limit: normalizeChatDailyLimit(r.chat_write_daily_limit, normalizeChatDailyLimit(base.chat_write_daily_limit)),
    rules: "rules" in r ? normalizeSendRules(r.rules) : normalizeSendRules(base.rules),
    internal_domains: "internal_domains" in r ? normalizeInternalDomains(r.internal_domains) : normalizeInternalDomains(base.internal_domains),
    review: normalizeSendReview(r.review, normalizeSendReview(base.review)),
  };
}

/** A non-empty string (trimmed, max 200 chars), else `fallback`. */
export function normalizeReplyTone(v: unknown, fallback = DEFAULT_REPLY_TONE): string {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : fallback;
}

export const REPLY_TONE_SOURCES = ["slack", "email", "session"] as const;
export type ReplyToneSource = (typeof REPLY_TONE_SOURCES)[number];
export type ReplyToneBySource = Record<ReplyToneSource, string | null>;
export const DEFAULT_REPLY_TONE_BY_SOURCE: ReplyToneBySource = { slack: null, email: null, session: null };

/** Merge a (partial) per-source tone patch over `base`: strings are trimmed (max 200), blank / null → null; absent keys keep `base`. */
export function normalizeReplyToneBySource(raw: unknown, base: ReplyToneBySource = DEFAULT_REPLY_TONE_BY_SOURCE): ReplyToneBySource {
  const r = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const one = (k: ReplyToneSource): string | null => {
    if (!(k in r)) return base[k] ?? null;
    const v = r[k];
    return typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : null;
  };
  return { slack: one("slack"), email: one("email"), session: one("session") };
}

export const PERSONAS = ["ned", "alfred", "oracle", "jarvis"] as const;
export type PersonaId = (typeof PERSONAS)[number];
export const normalizePersona = (v: unknown): PersonaId => (PERSONAS.includes(v as PersonaId) ? (v as PersonaId) : "ned");

export const NOTIFY_KINDS = ["session", "email", "slack", "jira", "github", "sentry", "calendar"] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];
export interface NedNotifications {
  enabled: boolean;
  kinds: Record<NotifyKind, boolean>;
  /** Banner for the morning briefing. */
  briefing: boolean;
  /** More than this many items at once → one summary banner instead of one per item. */
  summary_threshold: number;
  /** During quiet_hours: drop banners, or deliver them without sound. */
  quiet_delivery: "skip" | "silent";
  sound: boolean;
}
export const DEFAULT_NOTIFICATIONS: NedNotifications = {
  enabled: true,
  kinds: { session: true, email: true, slack: true, jira: true, github: true, sentry: true, calendar: true },
  briefing: true,
  summary_threshold: 3,
  quiet_delivery: "skip",
  sound: true,
};

/** Merge a (partial) notifications patch over `base` and coerce every field to its type. */
export function normalizeNotifications(raw: unknown, base: NedNotifications = DEFAULT_NOTIFICATIONS): NedNotifications {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<Record<keyof NedNotifications, unknown>>;
  const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
  const kr = (r.kinds && typeof r.kinds === "object" ? r.kinds : {}) as Record<string, unknown>;
  const kinds = Object.fromEntries(NOTIFY_KINDS.map((k) => [k, bool(kr[k], base.kinds[k])])) as Record<NotifyKind, boolean>;
  const th = Number(r.summary_threshold);
  return {
    enabled: bool(r.enabled, base.enabled),
    kinds,
    briefing: bool(r.briefing, base.briefing),
    summary_threshold: Number.isFinite(th) ? Math.max(0, Math.min(50, Math.trunc(th))) : base.summary_threshold,
    quiet_delivery: r.quiet_delivery === "silent" || r.quiet_delivery === "skip" ? r.quiet_delivery : base.quiet_delivery,
    sound: bool(r.sound, base.sound),
  };
}

export interface NedFilters {
  /** Channel names without "#", e.g. ["random", "mobile_dev_casual"]. */
  slack: {
    exclude_channels: string[];
    /** Channels followed even without a mention (agenda `slack.watch`, heartbeat). Excluded channels win. */
    watch_channels: string[];
    /**
     * Emoji names (no colons, lower-case, e.g. "white_check_mark", "+1"): a mention / DM / thread message I reacted to
     * with one of these counts as handled — out of agenda `slack.items`, `answered: true` in `all`, `needs_me: false`
     * in watch highlights. [] turns the check off (no extra `hasmy::emoji:` searches).
     */
    ack_reactions: string[];
    /** At most this many ack_reactions (from the front) are searched per agenda run (1..ACK_REACTIONS_MAX, default 3). */
    ack_check_max: number;
    /**
     * Slack user groups I belong to whose mentions also count (agenda `reason: "group"`): user-group IDs ("S0ABC123")
     * or handles without "@" ("mobile-dev"). [] = off (no extra search). At most GROUP_MENTIONS_MAX.
     */
    group_mentions: string[];
    /**
     * 그룹 핸들 → 유저그룹 ID ({"mobile-dev": "S0ABC123"}, ≤ GROUP_IDS_MAX): 대화창 보내기에서 `@mobile-dev` 를 진짜 그룹
     * 멘션(`<!subteam^S…>`)으로 바꿀 때 쓴다 — 커넥터에 유저그룹 목록 도구가 없어서 사람이 넣는다.
     */
    group_ids: Record<string, string>;
  };
  /** Jira project keys, e.g. ["MNT", "IP2"]. */
  jira: { exclude_projects: string[] };
}

const uniq = (xs: string[]) => [...new Set(xs)];

/** Default `filters.slack.ack_reactions` (used when the key is absent; an explicit [] stays empty). */
export const DEFAULT_ACK_REACTIONS = ["white_check_mark", "eyes", "+1", "heavy_check_mark"];
/** At most this many ack emoji — each one is an extra Slack search per agenda run. */
export const ACK_REACTIONS_MAX = 8;
/** Default `filters.slack.ack_check_max`: emoji searched per run (the rest of ack_reactions is kept but not searched). */
export const ACK_CHECK_MAX_DEFAULT = 3;
const normalizeAckCheckMax = (v: unknown): number => {
  const n = Number(v);
  return v == null || v === "" || !Number.isFinite(n) ? ACK_CHECK_MAX_DEFAULT : Math.max(1, Math.min(ACK_REACTIONS_MAX, Math.trunc(n)));
};

/** ":White_Check_Mark:" → "white_check_mark"; drops anything that can't be a Slack emoji name. */
export function normalizeAckReactions(v: unknown): string[] {
  if (v === undefined || v === null) return [...DEFAULT_ACK_REACTIONS];
  const list = typeof v === "string" ? v.split(/[,\s]+/) : strs(v);
  const names = list.map((e) => e.trim().replace(/^:+|:+$/g, "").toLowerCase()).filter((e) => /^[\p{Ll}\p{Lo}\p{N}_+'.-]{1,64}$/u.test(e));
  return uniq(names).slice(0, ACK_REACTIONS_MAX);
}
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** At most this many group mentions (one extra Slack search per group, same turn). */
export const GROUP_MENTIONS_MAX = 8;
/**
 * "@Mobile-Dev " → "mobile-dev" (handles lower-cased); "s0abc123" → "S0ABC123" (ID-shaped: s + 6+ alnum with a digit).
 * Deduped case-insensitively. Accepts a list or a comma / space separated string.
 */
export function normalizeGroupMentions(v: unknown): string[] {
  const list = typeof v === "string" ? v.split(/[,\s]+/) : strs(v);
  const out = list
    .map((e) => e.replace(/\s+/g, "").replace(/^@+/, ""))
    .filter((e) => /^[\p{L}\p{N}._-]{1,80}$/u.test(e))
    .map((e) => (/^s[a-z0-9]{6,}$/i.test(e) && /\d/.test(e) ? e.toUpperCase() : e.toLowerCase()));
  return uniq(out).slice(0, GROUP_MENTIONS_MAX);
}
/** User-group ID ("S0ABC123") vs. handle ("mobile-dev"). */
export const isGroupId = (g: string): boolean => /^S[A-Z0-9]{6,}$/.test(g) && /\d/.test(g);

export const GROUP_IDS_MAX = 20;
const GROUP_HANDLE_RE = /^[a-z0-9._-]{1,80}$/;
const GROUP_ID_RE = /^S[A-Z0-9]{6,}$/;
/** One "handle → id" entry from "@Mobile-Dev=S0ABC123" / "mobile-dev S0ABC123" / {handle, id}; null when unusable. */
function groupIdEntry(e: unknown): [string, string] | null {
  let h: unknown, id: unknown;
  if (typeof e === "string") [h, id] = e.trim().split(/\s*[=:\s]\s*/);
  else if (Array.isArray(e)) [h, id] = e;
  else if (e && typeof e === "object") ({ handle: h, id } = e as { handle?: unknown; id?: unknown });
  const handle = typeof h === "string" ? h.trim().replace(/^@+/, "").toLowerCase() : "";
  const gid = typeof id === "string" ? id.trim().toUpperCase() : "";
  return GROUP_HANDLE_RE.test(handle) && GROUP_ID_RE.test(gid) ? [handle, gid] : null;
}
const groupIdEntries = (v: unknown): unknown[] => (Array.isArray(v) ? v : v && typeof v === "object" ? Object.entries(v as Record<string, unknown>) : typeof v === "string" ? v.split(/[,\n]+/).filter((x) => x.trim()) : []);
/**
 * filters.slack.group_ids: a map, a list of "handle=ID" / {handle, id}, or a comma / newline separated string → a clean
 * {handle: id} map (handle lower-case without "@", id `^S[A-Z0-9]{6,}$`, ≤ GROUP_IDS_MAX, bad entries dropped).
 */
export function normalizeGroupIds(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of groupIdEntries(v)) {
    const kv = groupIdEntry(e);
    if (kv && Object.keys(out).length < GROUP_IDS_MAX) out[kv[0]] = kv[1];
  }
  return out;
}
/** PUT /api/config: filters.slack.group_ids with a bad entry / > 20 → the error, else null. */
export function groupIdsError(filters: unknown): string | null {
  const v = filters && typeof filters === "object" ? (filters as { slack?: { group_ids?: unknown } }).slack?.group_ids : undefined;
  if (v === undefined) return null;
  const list = groupIdEntries(v);
  if (!Array.isArray(v) && (!v || typeof v !== "object")) return "그룹 핸들 ↔ ID(filters.slack.group_ids)는 {핸들: ID} 또는 목록이어야 해";
  if (list.length > GROUP_IDS_MAX) return `그룹 핸들 ↔ ID 는 ${GROUP_IDS_MAX}개까지야`;
  const bad = list.find((e) => !groupIdEntry(e));
  return bad === undefined ? null : `그룹 핸들 ↔ ID "${String(Array.isArray(bad) ? bad.join("=") : typeof bad === "object" ? JSON.stringify(bad) : bad).slice(0, 60)}" — 핸들은 영문 소문자·숫자·._-, ID 는 S 로 시작하는 대문자·숫자 7자 이상(예: mobile-dev = S0ABC123)`;
}

/**
 * Coerce whatever came from YAML / PUT into clean filters. Channel names lose a leading "#" and spaces;
 * Jira keys are upper-cased and must look like a project key (they are pasted into JQL verbatim).
 */
export function normalizeFilters(raw: unknown): NedFilters {
  const f = (raw && typeof raw === "object" ? raw : {}) as { slack?: { exclude_channels?: unknown; watch_channels?: unknown; ack_reactions?: unknown; ack_check_max?: unknown; group_mentions?: unknown; group_ids?: unknown }; jira?: { exclude_projects?: unknown } };
  const chans = (v: unknown) => strs(v).map((c) => c.trim().replace(/^#+/, "").replace(/\s+/g, "")).filter((c) => c && c.length <= 80);
  const channels = chans(f.slack?.exclude_channels);
  const watch = chans(f.slack?.watch_channels);
  const projects = strs(f.jira?.exclude_projects).map((k) => k.trim().toUpperCase()).filter((k) => /^[A-Z][A-Z0-9_]{0,19}$/.test(k));
  return { slack: { exclude_channels: uniq(channels), watch_channels: uniq(watch).slice(0, 20), ack_reactions: normalizeAckReactions(f.slack?.ack_reactions), ack_check_max: normalizeAckCheckMax(f.slack?.ack_check_max), group_mentions: normalizeGroupMentions(f.slack?.group_mentions), group_ids: normalizeGroupIds(f.slack?.group_ids) }, jira: { exclude_projects: uniq(projects) } };
}

/** Deep-merge a partial filters patch over the current filters (a key that is present replaces that list). */
export function mergeFilters(cur: NedFilters, patch: unknown): NedFilters {
  const p = (patch && typeof patch === "object" ? patch : {}) as { slack?: object; jira?: object };
  return normalizeFilters({ slack: { ...cur.slack, ...(p.slack ?? {}) }, jira: { ...cur.jira, ...(p.jira ?? {}) } });
}

/** `AND project NOT IN (A, B)` for JQL, or "" when nothing is excluded. */
export function jqlExclude(f: NedFilters): string {
  return f.jira.exclude_projects.length ? `AND project NOT IN (${f.jira.exclude_projects.join(", ")})` : "";
}

/** The {{FILTERS}} block shared by heartbeat / briefing / agenda prompts. */
export function filtersPrompt(f: NedFilters): string {
  const ch = f.slack.exclude_channels, pj = f.jira.exclude_projects;
  if (!ch.length && !pj.length) return "(없음)";
  const lines = [
    `제외 채널: ${ch.length ? ch.map((c) => `#${c}`).join(", ") : "(없음)"} / 제외 Jira 프로젝트: ${pj.length ? pj.join(", ") : "(없음)"} — 이들에 속한 항목은 조회·보고하지 말 것`,
  ];
  if (pj.length) lines.push(`  - Jira: 모든 JQL 에 \`${jqlExclude(f)}\` 를 직접 넣는다 (ORDER BY 가 있으면 그 앞에). 결과에 그 프로젝트 이슈가 섞여 있어도 버린다.`);
  if (ch.length) lines.push(`  - Slack: 검색 결과에서 위 채널(${ch.map((c) => `#${c}`).join(", ")})의 메시지와 스레드는 버린다. 그 채널을 따로 조회하지도 않는다.`);
  return lines.join("\n");
}

/** Watched channels minus excluded ones (case-insensitive) — what the agenda / heartbeat actually follow. */
export function watchChannels(f: NedFilters): string[] {
  const ex = new Set(f.slack.exclude_channels.map((c) => c.toLowerCase()));
  return (f.slack.watch_channels ?? []).filter((c) => !ex.has(c.toLowerCase()));
}

/** Heartbeat / briefing {{FILTERS}} addendum for watched channels; "" when none. */
export function watchPrompt(f: NedFilters): string {
  const w = watchChannels(f);
  if (!w.length) return "";
  return [
    `팔로업 채널: ${w.map((c) => `#${c}`).join(", ")} — 멘션이 없어도 최근 대화를 본다 (채널별 \`slack_search_public_and_private\` \`in:#채널\` 한 번, 읽기만).`,
    "  - 나에게 향한 듯한 질문·요청, 내 일에 영향을 주는 결정, 마감이 걸린 것 → `action_items` (kind `slack`, 원문 permalink 를 `url` 로).",
    "  - 그 밖에 채널에서 정해진 것·중요한 변화 → `updates` (kind `slack`, 채널당 1줄). 잡담·단순 공유는 버린다.",
  ].join("\n");
}

export const AGENDA_SOURCE_KEYS = ["slack", "mail", "calendar", "jira", "github"] as const;
export type AgendaSourceMinutes = Record<(typeof AGENDA_SOURCE_KEYS)[number], number | null>;
export const DEFAULT_AGENDA_SOURCE_MINUTES: AgendaSourceMinutes = { slack: null, mail: null, calendar: null, jira: null, github: null };

/** null / missing / non-numeric / ≤0 → null (= agenda_refresh_minutes); numbers clamp to 1..1440 (integer). */
function normalizeSourceMinute(v: unknown): number | null {
  if (v == null || v === "" || typeof v === "boolean") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.max(1, Math.min(1440, Math.round(n)));
}

/** `patch` keys override `base` (a key missing from patch keeps base's value; an explicit null resets it). */
export function normalizeAgendaSourceMinutes(raw: unknown, base: AgendaSourceMinutes = DEFAULT_AGENDA_SOURCE_MINUTES): AgendaSourceMinutes {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return Object.fromEntries(AGENDA_SOURCE_KEYS.map((k) => [k, k in o ? normalizeSourceMinute(o[k]) : base[k]])) as AgendaSourceMinutes;
}

export type QuietScheduleMode = "normal" | "slow" | "pause";
export interface QuietSchedule {
  mode: QuietScheduleMode;
  /** slow: multiply every automatic interval by this (2..24). */
  slow_factor: number;
}
export const DEFAULT_QUIET_SCHEDULE: QuietSchedule = { mode: "slow", slow_factor: 6 };

/** Unknown mode → base's; slow_factor clamps to 2..24 (integer); missing keys keep base. */
export function normalizeQuietSchedule(raw: unknown, base: QuietSchedule = DEFAULT_QUIET_SCHEDULE): QuietSchedule {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const mode = o.mode === "normal" || o.mode === "slow" || o.mode === "pause" ? o.mode : base.mode;
  const n = Number(o.slow_factor);
  const slow_factor = o.slow_factor == null || o.slow_factor === "" || typeof o.slow_factor === "boolean" || !Number.isFinite(n) ? base.slow_factor : Math.max(2, Math.min(24, Math.round(n)));
  return { mode, slow_factor };
}

export interface IdleSchedule {
  enabled: boolean;
  /** Minutes since the latest user activity (dashboard ping, Claude Code session event, macOS input) — 10..1440. */
  after_minutes: number;
  /** How many consecutive automatic refreshes must all come back unchanged — 1..50. */
  unchanged_runs: number;
  mode: "slow" | "pause";
  /** slow: multiply every automatic interval by this (2..24). */
  slow_factor: number;
}
export const DEFAULT_IDLE_SCHEDULE: IdleSchedule = { enabled: true, after_minutes: 120, unchanged_runs: 6, mode: "slow", slow_factor: 6 };

export function normalizeIdleSchedule(raw: unknown, base: IdleSchedule = DEFAULT_IDLE_SCHEDULE): IdleSchedule {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const int = (v: unknown, min: number, max: number, fb: number) => {
    const n = Number(v);
    return v == null || v === "" || typeof v === "boolean" || !Number.isFinite(n) ? fb : Math.max(min, Math.min(max, Math.round(n)));
  };
  return {
    enabled: typeof o.enabled === "boolean" ? o.enabled : base.enabled,
    after_minutes: int(o.after_minutes, 10, 1440, base.after_minutes),
    unchanged_runs: int(o.unchanged_runs, 1, 50, base.unchanged_runs),
    mode: o.mode === "slow" || o.mode === "pause" ? o.mode : base.mode,
    slow_factor: int(o.slow_factor, 2, 24, base.slow_factor),
  };
}

/** Effective auto-refresh interval for one source (minutes ≥ 1). */
export function sourceRefreshMinutes(cfg: Pick<NedConfig, "agenda_refresh_minutes" | "agenda_source_minutes">, k: keyof AgendaSourceMinutes): number {
  return cfg.agenda_source_minutes?.[k] ?? Math.max(1, cfg.agenda_refresh_minutes || DEFAULT_CONFIG.agenda_refresh_minutes);
}

export const DEFAULT_CONFIG: NedConfig = {
  heartbeat_minutes: 10,
  signal_check_minutes: 60,
  heartbeat_skip_unchanged: true,
  briefing_time: "09:00",
  quiet_hours: { start: "23:00", end: "08:00" },
  quiet_schedule: DEFAULT_QUIET_SCHEDULE,
  idle_schedule: DEFAULT_IDLE_SCHEDULE,
  sources: { gmail: true, slack: true, jira: true, github: true, sentry: true, calendar: true },
  persona: "ned",
  filters: { slack: { exclude_channels: [], watch_channels: [], ack_reactions: [...DEFAULT_ACK_REACTIONS], ack_check_max: ACK_CHECK_MAX_DEFAULT, group_mentions: [], group_ids: {} }, jira: { exclude_projects: [] } },
  port: 7777,
  claude_model: null,
  claude_max_turns: 25,
  session_stale_minutes: 180,
  agenda_refresh_minutes: 60,
  agenda_source_minutes: DEFAULT_AGENDA_SOURCE_MINUTES,
  notify: "auto",
  notifications: DEFAULT_NOTIFICATIONS,
  actions: DEFAULT_ACTIONS,
  reply_tone: DEFAULT_REPLY_TONE,
  reply_tone_by_source: DEFAULT_REPLY_TONE_BY_SOURCE,
  draft_context_max_age_minutes: 180,
  draft_fast_model: "sonnet",
  drafts_pregenerate: false,
  agenda_all_limit: 20,
  agenda_context_batch: 5,
  agenda_thread_batch: 8,
  agenda_daily_budget_usd: 15,
  agenda_light_model: "sonnet",
  dashboard: DEFAULT_DASHBOARD,
  chat_ignore_budget: false,
  chat: DEFAULT_CHAT,
  archive: DEFAULT_ARCHIVE,
  history: DEFAULT_HISTORY,
  pet: DEFAULT_PET,
  updates: DEFAULT_UPDATES,
  responsibilities: [],
};

/** A finite number within [min, max] (truncated when `int`), else `fallback`. */
function numIn(v: unknown, min: number, max: number, fallback: number, int = true): number {
  const n = Number(v);
  if (v == null || v === "" || !Number.isFinite(n)) return fallback;
  const c = Math.max(min, Math.min(max, n));
  return int ? Math.trunc(c) : c;
}

export function loadConfig(): NedConfig {
  let cfg: NedConfig;
  if (!fs.existsSync(CONFIG_PATH)) {
    fs.writeFileSync(CONFIG_PATH, YAML.stringify(DEFAULT_CONFIG));
    cfg = { ...DEFAULT_CONFIG, filters: normalizeFilters(DEFAULT_CONFIG.filters) };
  } else {
    const parsed = (YAML.parse(fs.readFileSync(CONFIG_PATH, "utf8")) ?? {}) as Partial<NedConfig>;
    const filters = mergeFilters(normalizeFilters(DEFAULT_CONFIG.filters), parsed.filters);
    cfg = {
      ...DEFAULT_CONFIG,
      ...parsed,
      sources: { ...DEFAULT_CONFIG.sources, ...(parsed.sources ?? {}) },
      persona: normalizePersona(parsed.persona),
      notifications: normalizeNotifications(parsed.notifications),
      actions: normalizeActions(parsed.actions),
      reply_tone: normalizeReplyTone(parsed.reply_tone),
      reply_tone_by_source: normalizeReplyToneBySource(parsed.reply_tone_by_source),
      draft_context_max_age_minutes: Number.isFinite(Number(parsed.draft_context_max_age_minutes)) && Number(parsed.draft_context_max_age_minutes) >= 0 ? Number(parsed.draft_context_max_age_minutes) : DEFAULT_CONFIG.draft_context_max_age_minutes,
      drafts_pregenerate: parsed.drafts_pregenerate === true,
      heartbeat_skip_unchanged: parsed.heartbeat_skip_unchanged !== false,
      chat_ignore_budget: parsed.chat_ignore_budget === true,
      chat: normalizeChat(parsed.chat),
      archive: normalizeArchive(parsed.archive),
      history: normalizeHistory(parsed.history),
      pet: normalizePet(parsed.pet),
      updates: normalizeUpdates(parsed.updates),
      responsibilities: normalizeResponsibilities(parsed.responsibilities, { stableIds: true }),
      dashboard: normalizeDashboard(parsed.dashboard, DEFAULT_DASHBOARD, watchChannels(filters)),
      agenda_source_minutes: normalizeAgendaSourceMinutes(parsed.agenda_source_minutes),
      quiet_schedule: normalizeQuietSchedule(parsed.quiet_schedule),
      idle_schedule: normalizeIdleSchedule(parsed.idle_schedule),
      agenda_all_limit: numIn(parsed.agenda_all_limit, 1, 50, DEFAULT_CONFIG.agenda_all_limit),
      agenda_context_batch: numIn(parsed.agenda_context_batch, 1, 10, DEFAULT_CONFIG.agenda_context_batch),
      agenda_thread_batch: numIn(parsed.agenda_thread_batch, 0, 20, DEFAULT_CONFIG.agenda_thread_batch),
      agenda_daily_budget_usd: numIn(parsed.agenda_daily_budget_usd, 0, 10_000, DEFAULT_CONFIG.agenda_daily_budget_usd, false),
      agenda_light_model: parsed.agenda_light_model === null ? null : typeof parsed.agenda_light_model === "string" && parsed.agenda_light_model.trim() ? parsed.agenda_light_model.trim() : DEFAULT_CONFIG.agenda_light_model,
      filters,
    };
  }
  const envPort = portOverride();
  return envPort ? { ...cfg, port: envPort } : cfg;
}

/** `NED_PORT` env overrides `config.yaml`'s port (used by Ned.app and tests). Never persisted. */
function portOverride(): number | null {
  const n = Number(process.env.NED_PORT);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
}

export function saveConfig(cfg: NedConfig): void {
  let out = cfg;
  if (portOverride() && fs.existsSync(CONFIG_PATH)) {
    // Keep the file's own port: the env override is per-process, not a setting.
    const onDisk = (YAML.parse(fs.readFileSync(CONFIG_PATH, "utf8")) ?? {}) as Partial<NedConfig>;
    out = { ...cfg, port: onDisk.port ?? DEFAULT_CONFIG.port };
  }
  backupConfigFile();
  fs.writeFileSync(CONFIG_PATH, YAML.stringify(out));
  stampConfig();
}

// ---------- updated_at: the version token for PUT /api/config's if_updated_at ----------
let lastStamp = 0;
/**
 * After a save: set the file's mtime to a fresh, strictly increasing whole ms, so configUpdatedAt() changes on every
 * save (even two within one ms) while a hand edit of config.yaml (new mtime) still reads as a change.
 */
function stampConfig(): void {
  const now = Math.max(Date.now(), lastStamp + 1, Math.floor(configUpdatedAt()) + 1);
  lastStamp = now;
  try { fs.utimesSync(CONFIG_PATH, new Date(now), new Date(now)); } catch { /* the mtime still moved with the write */ }
}
/** config.yaml's mtime in whole ms (0 when missing). Changes on every saveConfig and on any hand edit. */
export function configUpdatedAt(): number {
  try { return Math.floor(fs.statSync(CONFIG_PATH).mtimeMs); } catch { return 0; }
}

// ---------- backups: ~/.ned/config-backups/config-<ISO>.yaml, newest CONFIG_BACKUP_KEEP kept ----------
export const CONFIG_BACKUP_KEEP = 10;
const BACKUP_RE = /^config-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:-\d+)?\.yaml$/;
export const configBackupDir = () => path.join(path.dirname(CONFIG_PATH), "config-backups");
export interface ConfigBackup { name: string; at: number; size: number }

/** Copy the current config.yaml (if any) into the backup dir, then drop all but the newest CONFIG_BACKUP_KEEP. */
export function backupConfigFile(): string | null {
  if (!fs.existsSync(CONFIG_PATH)) return null;
  const dir = configBackupDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    const stem = `config-${new Date().toISOString().replace(/:/g, "-").replace(".", "-")}`;
    let name = `${stem}.yaml`;
    for (let i = 1; fs.existsSync(path.join(dir, name)); i++) name = `${stem}-${i}.yaml`;
    fs.copyFileSync(CONFIG_PATH, path.join(dir, name));
    for (const old of listConfigBackups().slice(CONFIG_BACKUP_KEEP)) fs.rmSync(path.join(dir, old.name), { force: true });
    return name;
  } catch {
    return null; // a backup failure never blocks the save itself
  }
}

/** Newest first (by the time in the name, then file mtime). */
export function listConfigBackups(): ConfigBackup[] {
  const dir = configBackupDir();
  let names: string[];
  try { names = fs.readdirSync(dir).filter((n) => BACKUP_RE.test(n)); } catch { return []; }
  return names
    .map((name) => {
      const st = fs.statSync(path.join(dir, name));
      const iso = name.replace(/^config-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z.*$/, "$1T$2:$3:$4.$5Z");
      const at = Date.parse(iso);
      return { name, at: Number.isFinite(at) ? at : Math.floor(st.mtimeMs), size: st.size };
    })
    .sort((a, b) => b.at - a.at || b.name.localeCompare(a.name, "en", { numeric: true }));
}

/** Restore a backup (by exact name from listConfigBackups) over config.yaml — the current file is backed up first. */
export function restoreConfigBackup(name: unknown): NedConfig {
  if (typeof name !== "string" || !BACKUP_RE.test(name)) throw new Error("bad backup name");
  const file = path.join(configBackupDir(), name);
  if (!fs.existsSync(file)) throw new Error("no such backup");
  const parsed = YAML.parse(fs.readFileSync(file, "utf8")) ?? {};
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("backup is not a config");
  saveConfig(parsed as NedConfig); // backs up the current file, keeps the file's port under NED_PORT
  return loadConfig();
}

// ---------- PUT /api/config: deep merge + change log ----------
const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** `patch` over `base`: plain objects merge key by key (recursively), anything else (arrays, null, scalars) replaces. Keys absent from `patch` are kept. */
export function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlain(base) || !isPlain(patch)) return (patch === undefined ? base : patch) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || UNSAFE_KEYS.has(k)) continue; // a JSON body can carry "__proto__" as an own key
    out[k] = isPlain(out[k]) && isPlain(v) ? deepMerge(out[k], v) : v;
  }
  return out as T;
}

/** Leaf-level differences (`a.b.c`), arrays compared whole. */
export function configChanges(before: unknown, after: unknown, prefix = ""): Array<{ key: string; from: unknown; to: unknown }> {
  if (isPlain(before) && isPlain(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    return keys.flatMap((k) => configChanges(before[k], after[k], prefix ? `${prefix}.${k}` : k));
  }
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ key: prefix, from: before, to: after }];
}

/** One log value: strings as-is, the rest as JSON; clamped to 200 chars. */
export function logValue(v: unknown): string {
  const s = v === undefined ? "(없음)" : typeof v === "string" ? v : JSON.stringify(v);
  return s.length > 200 ? `${s.slice(0, 199)}…` : s;
}

export function inQuietHours(cfg: NedConfig, now = new Date()): boolean {
  if (!cfg.quiet_hours) return false;
  // Tolerate a hand-edited config: a missing/invalid "HH:MM" disables quiet hours instead of throwing.
  const toMin = (s: unknown): number | null => {
    if (typeof s !== "string" || !/^\d{1,2}:\d{2}$/.test(s.trim())) return null;
    const [h, m] = s.trim().split(":").map(Number);
    return h * 60 + m;
  };
  const start = toMin(cfg.quiet_hours.start);
  const end = toMin(cfg.quiet_hours.end);
  if (start === null || end === null) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  return start <= end ? cur >= start && cur < end : cur >= start || cur < end;
}
