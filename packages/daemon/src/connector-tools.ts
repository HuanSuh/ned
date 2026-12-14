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
 * 새 서버: listJiraIssueComments · searchConfluence · getConfluenceContent · getAccessibleAtlassianResources, 그리고
 * discover(작업 이름 찾기) + executeRead(서버가 읽기 등급으로 분류한 작업만 실행 — 쓰기는 executeWrite/Destructive 로 갈림).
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
  "discover",
  "executeRead",
] as const;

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
