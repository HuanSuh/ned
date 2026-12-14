/**
 * claude.ai 커넥터 도구 이름 — 대화창(chat.ts)·agenda·초안이 같이 쓴다. 이름은 이 Mac 의 실제 커넥터 도구 목록 기준이고,
 * 확신 없는 이름은 넣지 않는다(없는 이름을 --allowedTools 에 넣어도 무해하지만, 있는 쓰기 도구를 넣으면 위험하다).
 */

/**
 * Atlassian 커넥터는 서버 이름이 바뀌었다: 옛 `claude.ai Atlassian` (`mcp__claude_ai_Atlassian__*`) →
 * 새 `claude.ai Atlassian MCP` (`mcp__claude_ai_Atlassian_MCP__*`). 어느 쪽이 붙어 있어도 되게 두 이름 모두 돌려준다.
 * 읽기 도구에만 쓴다 — 쓰기(executeWrite / executeDestructive / create* / edit* / transition*)는 절대 여기로 넘기지 않는다.
 */
export const ATLASSIAN_PREFIXES = ["mcp__claude_ai_Atlassian__", "mcp__claude_ai_Atlassian_MCP__"] as const;
export function atlassianTools(names: readonly string[]): string[] {
  return names.flatMap((n) => ATLASSIAN_PREFIXES.map((p) => `${p}${n}`));
}

/**
 * Jira/Confluence 읽기 (대화창). 옛 서버: getVisibleJiraProjects · fetch · getConfluencePage · searchConfluenceUsingCql.
 * 새 서버: listJiraIssueComments · searchConfluence · getConfluenceContent · getAccessibleAtlassianResources.
 * discover / executeRead 는 넣지 않는다 — 임의 작업 이름을 실행하는 통로라, 읽기 등급 분류를 서버에만 맡기게 된다(보안 리뷰).
 */
export const JIRA_READ_NAMES = [
  "searchJiraIssuesUsingJql",
  "getJiraIssue",
  "listJiraIssueComments",
  "getVisibleJiraProjects",
  "atlassianUserInfo",
  "getAccessibleAtlassianResources",
  "search",
  "fetch",
  "getConfluencePage",
  "searchConfluenceUsingCql",
  "searchConfluence",
  "getConfluenceContent",
] as const;

/**
 * 커넥터 쓰기 도구 — 대화창 `--settings` 의 permissions.deny 로 넣는다(가드 훅이 실패해도, 사용자 settings 의 allow 규칙이
 * 있어도 deny 가 이긴다). 이름은 이 Mac 의 실제 도구 목록 + 옛 Atlassian 서버의 쓰기 도구. 없는 이름은 무해.
 * 대화창에서만 쓴다 — 확인 카드 실행(actions.ts)은 별도 프로세스라 영향 없음.
 */
const ATLASSIAN_WRITE_NAMES = [
  // 새 서버 (claude.ai Atlassian MCP)
  "createJiraIssue", "editJiraIssue", "addOrEditJiraIssueComment", "transitionJiraIssue", "createConfluenceContent", "updateConfluenceContent",
  "addGraphContext", "showConfluenceEditor", "executeWrite", "executeDestructive", "discover", "executeRead",
  // 옛 서버 (claude.ai Atlassian)
  "addCommentToJiraIssue", "addWorklogToJiraIssue", "createIssueLink", "createConfluencePage", "updateConfluencePage",
  "createConfluenceFooterComment", "createConfluenceInlineComment",
];
export const CONNECTOR_WRITE_TOOLS: string[] = [
  ...["slack_send_message", "slack_send_message_draft", "slack_schedule_message", "slack_create_canvas", "slack_update_canvas"].map((t) => `mcp__claude_ai_Slack__${t}`),
  ...[
    "send_message", "reply", "forward", "create_draft", "update_draft", "delete_draft", "create_label", "update_label", "delete_label",
    "label_message", "label_thread", "unlabel_message", "unlabel_thread", "update_message_labels", "apply_sensitive_message_label", "apply_sensitive_thread_label",
    "mark_message_spam", "mark_thread_spam", "unmark_message_spam", "unmark_thread_spam", "trash_message", "trash_thread", "untrash_message", "untrash_thread",
  ].map((t) => `mcp__claude_ai_Gmail__${t}`),
  ...["create_event", "update_event", "delete_event", "respond_to_event"].map((t) => `mcp__claude_ai_Google_Calendar__${t}`),
  ...["create_file", "update_file", "copy_file", "share_file", "trash_file", "request_access"].map((t) => `mcp__claude_ai_Google_Drive__${t}`),
  ...atlassianTools(ATLASSIAN_WRITE_NAMES),
  ...[
    "manage_amp_branches", "manage_amp_context", "manage_amp_entities", "manage_amp_events", "manage_amp_properties", "share_amp_entities",
    "create_group_types", "run_amp", "check_feedback_requests", "use_amplitude_ai_feedback", "use_amplitude_chart_monitors", "use_amplitude_data_connections",
  ].map((t) => `mcp__claude_ai_Amplitude__${t}`),
  ...[
    "update_issue", "add_issue_note", "link_issue", "unlink_issue", "submit_feedback_to_sentry_team", "approve_snapshot", "onboarding_status_update",
    "add_team_to_project", "remove_team_from_project", "create_alert_rule", "create_dsn", "create_metric_monitor", "create_monitor", "create_project", "create_team",
    "create_uptime_monitor", "delete_alert_rule", "delete_metric_monitor", "delete_monitor_environment", "delete_uptime_monitor", "update_alert_rule", "update_dsn",
    "update_metric_monitor", "update_project", "update_uptime_monitor",
  ].map((t) => `mcp__Sentry__${t}`),
  ...["create", "delete", "update", "batch"].map((t) => `mcp__claude_ai_Claude_Docs__${t}`),
];

/** gh 쓰기 명령 — 대화창 permissions.deny (Bash 규칙). 허용 목록(CHAT_BASH_PREFIXES)은 읽기뿐이지만 사용자 allow(Bash(gh:*) 등)를 덮으려고. */
export const GH_WRITE_BASH_DENY: string[] = [
  "gh pr create", "gh pr merge", "gh pr close", "gh pr reopen", "gh pr edit", "gh pr comment", "gh pr review", "gh pr ready", "gh pr checkout",
  "gh issue create", "gh issue close", "gh issue reopen", "gh issue edit", "gh issue comment", "gh issue delete", "gh issue transfer",
  "gh api", "gh repo", "gh release", "gh workflow", "gh run rerun", "gh run cancel", "gh secret", "gh variable", "gh auth", "gh gist", "gh label", "gh extension",
  "orca terminal", "orca worktree",
].map((c) => `Bash(${c}:*)`);

/** 대화창 deny 규칙 전체: 커넥터 쓰기 + gh 쓰기 + 파일 쓰기·웹 built-in. */
export const CHAT_DENY_RULES: string[] = [...CONNECTOR_WRITE_TOOLS, ...GH_WRITE_BASH_DENY, "Write", "Edit", "NotebookEdit", "WebFetch", "WebSearch"];

/** Amplitude: 이름 자체가 읽기인 도구(get_* / search_* / query_* / render_*). check_feedback_requests 는 뺐다(외부 피드백 경로). */
export const AMPLITUDE_READ_TOOLS = [
  "get_amplitude_context",
  "search_amp_entities",
  "search_amp_data_taxonomy",
  "get_amp_taxonomy",
  "get_amplitude_charts",
  "query_amplitude_data",
  "render_amplitude_chart",
  "get_from_url",
  "get_amp_user_data",
  "get_amp_session_replay_info",
  "get_agent_results",
].map((t) => `mcp__claude_ai_Amplitude__${t}`);

/**
 * Amplitude 읽기·쓰기 혼합 도구: `action` 인자로 갈린다. allow 는 읽기 action 화이트리스트, default 는 action 을 빼면
 * 서버가 쓰는 값(도구 설명 기준 — dashboards/notebooks 는 기본값이 없어 action 필수). 대화창 가드(scripts/chat-guard.mjs)가
 * 이 표 밖의 action(create/edit/update/delete/sync/export/subscribe/start/모르는 값)을 거부한다.
 */
export const AMPLITUDE_MIXED_TOOLS: Record<string, { allow: string[]; default?: string }> = {
  mcp__claude_ai_Amplitude__use_amp_dashboards: { allow: ["get"] },
  mcp__claude_ai_Amplitude__use_amp_notebooks: { allow: ["get"] },
  mcp__claude_ai_Amplitude__use_amp_experiments: { allow: ["get", "analyze"], default: "get" },
  mcp__claude_ai_Amplitude__use_amp_flags: { allow: ["get", "list_deployments"], default: "get" },
  mcp__claude_ai_Amplitude__use_amplitude_cohorts: { allow: ["list", "get", "find", "membership", "get_destinations", "get_syncs", "get_history"], default: "list" },
  mcp__claude_ai_Amplitude__use_amplitude_metrics: { allow: ["get_metrics", "get_goals", "get_goal_alert"] },
};

/** Google Drive 읽기. request_access(소유자에게 요청을 보냄)·copy/create/update/trash/share 는 뺐다. */
export const DRIVE_READ_TOOLS = [
  "search_files",
  "read_file_content",
  "download_file_content",
  "get_file_metadata",
  "get_file_permissions",
  "list_recent_files",
  "list_shared_drives",
  "get_shared_drive_metadata",
  "list_file_revisions",
].map((t) => `mcp__claude_ai_Google_Drive__${t}`);
