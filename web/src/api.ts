export interface BotStatus {
  running: boolean
  polling: boolean
  id: number | null
  username: string | null
  first_name: string | null
  started_at: number | null
  uptime_seconds: number
}

export interface ModelOverview {
  default_provider: string
  default_model: string
  provider_count: number
}

export interface PermissionsOverview {
  mode: 'whitelist' | 'blacklist'
  admin_count: number
  whitelist_count: number
  blacklist_count: number
}

export interface StatsOverview {
  users_count: number
  sessions_count: number
}

export interface RuntimeEvent {
  timestamp: string
  level: 'INFO' | 'READY' | 'WARN' | 'ERROR'
  source: string
  message: string
}

export interface OverviewResponse {
  bot: BotStatus
  model: ModelOverview
  permissions: PermissionsOverview
  stats: StatsOverview
  events: RuntimeEvent[]
}

export async function fetchOverview(
  signal?: AbortSignal,
): Promise<OverviewResponse> {
  const response = await fetch('/api/overview', {
    signal,
    headers: {
      Accept: 'application/json',
    },
  })

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`.trim())
  }

  return (await response.json()) as OverviewResponse
}

export interface BotCapabilities {
  can_join_groups: boolean
  can_read_all_group_messages: boolean
  supports_inline_queries: boolean
  has_topics_enabled: boolean
  allows_users_to_create_topics: boolean
}

export interface BotProfileResponse {
  initialized: boolean
  running: boolean
  id: number | null
  name: string | null
  first_name: string | null
  username: string | null
  short_description: string | null
  description: string | null
  has_avatar: boolean
  avatar_url: string | null
  capabilities: BotCapabilities
}

export interface BotProfileUpdatePayload {
  name?: string
  short_description?: string
  description?: string
}

async function parseErrorMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { detail?: unknown }
    if (typeof body.detail === 'string' && body.detail.trim()) {
      return body.detail
    }
  } catch {
    // ignore non-json error response
  }
  return `HTTP ${response.status} ${response.statusText}`.trim()
}

export async function fetchBotProfile(
  refresh = false,
  signal?: AbortSignal,
): Promise<BotProfileResponse> {
  const url = refresh ? '/api/bot/profile?refresh=true' : '/api/bot/profile'
  const response = await fetch(url, {
    signal,
    headers: {
      Accept: 'application/json',
    },
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as BotProfileResponse
}

export async function updateBotProfile(
  payload: BotProfileUpdatePayload,
): Promise<BotProfileResponse> {
  const response = await fetch('/api/bot/profile', {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as BotProfileResponse
}

export interface BotTelegramConfigResponse {
  token_masked: string
  token_configured: boolean
  base_url: string
  base_file_url: string
  default_base_url: string
  default_base_file_url: string
  pending_restart: boolean
}

export interface BotTelegramConfigUpdatePayload {
  token?: string
  base_url?: string
  base_file_url?: string
  restart?: boolean
}

export interface BotRestartResponse {
  status: string
  bot: BotStatus
}

export async function fetchBotConfig(
  signal?: AbortSignal,
): Promise<BotTelegramConfigResponse> {
  const response = await fetch('/api/bot/config', {
    signal,
    headers: {
      Accept: 'application/json',
    },
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as BotTelegramConfigResponse
}

export async function updateBotConfig(
  payload: BotTelegramConfigUpdatePayload,
): Promise<BotTelegramConfigResponse> {
  const response = await fetch('/api/bot/config', {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as BotTelegramConfigResponse
}

export async function restartBot(): Promise<BotRestartResponse> {
  const response = await fetch('/api/bot/restart', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
    },
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as BotRestartResponse
}

export interface PrivateUserItem {
  id: number
  full_name: string
  username: string | null
  is_admin: boolean
  has_session: boolean
  message_count: number
  provider: string | null
  model: string | null
}

export interface PrivateUserListResponse {
  total: number
  items: PrivateUserItem[]
}

export async function fetchPrivateUsers(
  signal?: AbortSignal,
): Promise<PrivateUserListResponse> {
  const response = await fetch('/api/bot/private/users', {
    signal,
    headers: {
      Accept: 'application/json',
    },
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as PrivateUserListResponse
}

export interface KnownUserBrief {
  full_name: string
  username: string | null
}

export interface PermissionsConfigResponse {
  mode: 'whitelist' | 'blacklist'
  admin: number[]
  whitelist: number[]
  blacklist: number[]
  known_users: Record<string, KnownUserBrief>
}

export interface PermissionsConfigUpdatePayload {
  mode: 'whitelist' | 'blacklist'
  admin: number[]
  whitelist: number[]
  blacklist: number[]
}

export async function fetchPermissionsConfig(
  signal?: AbortSignal,
): Promise<PermissionsConfigResponse> {
  const response = await fetch('/api/bot/permissions', {
    signal,
    headers: {
      Accept: 'application/json',
    },
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as PermissionsConfigResponse
}

export async function updatePermissionsConfig(
  payload: PermissionsConfigUpdatePayload,
): Promise<PermissionsConfigResponse> {
  const response = await fetch('/api/bot/permissions', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as PermissionsConfigResponse
}

export type ProviderType = 'openai-chat' | 'openai-responses' | 'anthropic'

export type ModelLimitSource = 'manual' | 'models.dev' | 'none'

export interface ModelLimitView {
  max_context: number | null
  max_output: number | null
  auto_max_context: number | null
  auto_max_output: number | null
  manual_max_context: number | null
  manual_max_output: number | null
  source: ModelLimitSource
}

export interface ModelLimitInput {
  max_context?: number | null
  max_output?: number | null
}

export interface ModelProviderView {
  name: string
  type: ProviderType
  base_url: string
  api_key_masked: string
  api_key_configured: boolean
  models: string[]
  model_limits: Record<string, ModelLimitView>
}

export interface ModelsConfigResponse {
  default_provider: string
  default_model: string
  providers: ModelProviderView[]
  catalog_synced_at: number | null
  catalog_model_count: number
}

export interface ModelProviderInput {
  name: string
  original_name?: string | null
  type: ProviderType
  base_url: string
  api_key?: string | null
  models: string[]
  model_limits?: Record<string, ModelLimitInput>
}

export interface ModelsConfigUpdatePayload {
  default_provider: string
  default_model: string
  providers: ModelProviderInput[]
}

export async function fetchModelsConfig(
  signal?: AbortSignal,
): Promise<ModelsConfigResponse> {
  const response = await fetch('/api/models', {
    signal,
    headers: {
      Accept: 'application/json',
    },
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as ModelsConfigResponse
}

export async function updateModelsConfig(
  payload: ModelsConfigUpdatePayload,
): Promise<ModelsConfigResponse> {
  const response = await fetch('/api/models', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as ModelsConfigResponse
}

export async function refreshModelsCatalog(): Promise<ModelsConfigResponse> {
  const response = await fetch('/api/models/catalog/refresh', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
    },
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as ModelsConfigResponse
}

export interface FetchProviderModelsRequest {
  type: ProviderType
  base_url: string
  api_key?: string | null
  original_name?: string | null
}

export interface FetchProviderModelsResponse {
  models: string[]
  total: number
}

export async function fetchProviderModels(
  payload: FetchProviderModelsRequest,
): Promise<FetchProviderModelsResponse> {
  const response = await fetch('/api/models/fetch', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as FetchProviderModelsResponse
}

export interface LogEntry {
  seq: number
  timestamp: string
  level: string
  logger: string
  message: string
  traceback: string | null
}

export interface LogsResponse {
  items: LogEntry[]
  latest_seq: number
  total_buffered: number
  counts: Record<string, number>
}

export interface LogsClearResponse {
  status: string
  cleared: number
}

export interface FetchLogsParams {
  level?: string
  q?: string
  after_seq?: number
  limit?: number
}

export async function fetchLogs(
  params: FetchLogsParams = {},
  signal?: AbortSignal,
): Promise<LogsResponse> {
  const search = new URLSearchParams()
  if (params.level && params.level !== 'ALL') {
    search.set('level', params.level)
  }
  if (params.q && params.q.trim()) {
    search.set('q', params.q.trim())
  }
  if (params.after_seq !== undefined && params.after_seq > 0) {
    search.set('after_seq', String(params.after_seq))
  }
  if (params.limit !== undefined) {
    search.set('limit', String(params.limit))
  }

  const qs = search.toString()
  const response = await fetch(qs ? `/api/logs?${qs}` : '/api/logs', {
    signal,
    headers: {
      Accept: 'application/json',
    },
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as LogsResponse
}

export async function clearLogs(): Promise<LogsClearResponse> {
  const response = await fetch('/api/logs', {
    method: 'DELETE',
    headers: {
      Accept: 'application/json',
    },
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as LogsClearResponse
}

export type PersonaMode = 'agent' | 'chat'

export interface PersonaItem {
  id: string
  name: string
  description: string
  prompt: string
  tools?: string[] | null
}

export interface PersonaGroup {
  active_id: string | null
  items: PersonaItem[]
}

export interface PersonasResponse {
  agent: PersonaGroup
  chat: PersonaGroup
}

export async function fetchPersonas(
  signal?: AbortSignal,
): Promise<PersonasResponse> {
  const response = await fetch('/api/personas', {
    signal,
    headers: {
      Accept: 'application/json',
    },
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as PersonasResponse
}

export async function updateAllPersonas(
  payload: PersonasResponse,
): Promise<PersonasResponse> {
  const response = await fetch('/api/personas', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as PersonasResponse
}

export async function updatePersonaGroup(
  mode: PersonaMode,
  payload: PersonaGroup,
): Promise<PersonasResponse> {
  const response = await fetch(`/api/personas/${mode}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as PersonasResponse
}

export type PrivateSessionTitleStatus = 'pending' | 'auto' | 'manual'

export interface PrivateSessionSummary {
  id: number
  user_id: number
  topic_id: number
  title: string
  title_status: PrivateSessionTitleStatus
  mode: PersonaMode
  is_active: boolean
  provider: string | null
  model: string | null
  effective_provider: string
  effective_model: string
  message_count: number
  created_at: string
  updated_at: string
}

export interface PrivateSessionListResponse {
  user_id: number
  total: number
  items: PrivateSessionSummary[]
}

export interface PrivateSessionMessagePart {
  part_kind?: string
  content?: unknown
  tool_name?: string
  args?: unknown
  timestamp?: string
  [key: string]: unknown
}

export interface PrivateSessionMessageUsage {
  input_tokens?: number
  output_tokens?: number
  cache_read_tokens?: number
  [key: string]: unknown
}

export interface PrivateSessionMessage {
  kind?: string
  parts?: PrivateSessionMessagePart[]
  model_name?: string
  timestamp?: string
  usage?: PrivateSessionMessageUsage
  instructions?: string
  [key: string]: unknown
}

export interface PrivateSessionDetailResponse extends PrivateSessionSummary {
  messages: PrivateSessionMessage[]
}

export interface PrivateSessionCreatePayload {
  title?: string | null
  provider?: string | null
  model?: string | null
}

export interface PrivateSessionUpdatePayload {
  title?: string | null
  mode?: PersonaMode | null
  provider?: string | null
  model?: string | null
  reset_model?: boolean
}

export interface PrivateSessionDeleteResponse {
  deleted_id: number
  next_active_id: number | null
}

export async function fetchPrivateUserSessions(
  userId: number,
  signal?: AbortSignal,
): Promise<PrivateSessionListResponse> {
  const response = await fetch(`/api/bot/private/users/${userId}/sessions`, {
    signal,
    headers: {
      Accept: 'application/json',
    },
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as PrivateSessionListResponse
}

export async function createPrivateUserSession(
  userId: number,
  payload: PrivateSessionCreatePayload = {},
): Promise<PrivateSessionSummary> {
  const response = await fetch(`/api/bot/private/users/${userId}/sessions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as PrivateSessionSummary
}

export async function fetchPrivateSessionDetail(
  userId: number,
  sessionId: number,
  signal?: AbortSignal,
): Promise<PrivateSessionDetailResponse> {
  const response = await fetch(
    `/api/bot/private/users/${userId}/sessions/${sessionId}`,
    {
      signal,
      headers: {
        Accept: 'application/json',
      },
    },
  )

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as PrivateSessionDetailResponse
}

export async function updatePrivateSession(
  userId: number,
  sessionId: number,
  payload: PrivateSessionUpdatePayload,
): Promise<PrivateSessionSummary> {
  const response = await fetch(
    `/api/bot/private/users/${userId}/sessions/${sessionId}`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    },
  )

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as PrivateSessionSummary
}

export async function activatePrivateSession(
  userId: number,
  sessionId: number,
): Promise<PrivateSessionSummary> {
  const response = await fetch(
    `/api/bot/private/users/${userId}/sessions/${sessionId}/activate`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/json',
      },
    },
  )

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as PrivateSessionSummary
}

export async function clearPrivateSession(
  userId: number,
  sessionId: number,
): Promise<PrivateSessionSummary> {
  const response = await fetch(
    `/api/bot/private/users/${userId}/sessions/${sessionId}/clear`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/json',
      },
    },
  )

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as PrivateSessionSummary
}

export async function deletePrivateSession(
  userId: number,
  sessionId: number,
): Promise<PrivateSessionDeleteResponse> {
  const response = await fetch(
    `/api/bot/private/users/${userId}/sessions/${sessionId}`,
    {
      method: 'DELETE',
      headers: {
        Accept: 'application/json',
      },
    },
  )

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as PrivateSessionDeleteResponse
}

export interface PrivateChatSettings {
  stream_draft: boolean
  default_mode: PersonaMode
  auto_title: boolean
}

export async function fetchPrivateChatSettings(
  signal?: AbortSignal,
): Promise<PrivateChatSettings> {
  const response = await fetch('/api/bot/private/settings', {
    signal,
    headers: {
      Accept: 'application/json',
    },
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as PrivateChatSettings
}

export async function updatePrivateChatSettings(
  payload: PrivateChatSettings,
): Promise<PrivateChatSettings> {
  const response = await fetch('/api/bot/private/settings', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as PrivateChatSettings
}

export interface TerminalToolConfig {
  enabled: boolean
  workspace_root: string
  shell: string
  timeout_seconds: number
}

export interface FileToolsConfig {
  enabled: boolean
  read_enabled: boolean
  write_enabled: boolean
  edit_enabled: boolean
  restrict_to_workspace: boolean
  max_lines: number
  max_chars: number
  max_media_bytes: number
  max_diff_chars: number
}

export type SSHAuthType = 'key' | 'password'

export interface SSHProfile {
  name: string
  host: string
  port: number
  username: string
  auth_type: SSHAuthType
  key_path: string
  password: string
  description: string
}

export interface SSHToolConfig {
  enabled: boolean
  timeout_seconds: number
  profiles: SSHProfile[]
}

export interface ImageGenToolConfig {
  enabled: boolean
  base_url: string
  api_key: string
  model: string
  default_size: string
  timeout_seconds: number
}

export interface ToolCatalogItem {
  id: string
  name: string
  category: string
  description: string
  tool_name: string
  enabled: boolean
}

export interface ToolsConfigResponse {
  catalog: ToolCatalogItem[]
  terminal: TerminalToolConfig
  file_tools: FileToolsConfig
  ssh: SSHToolConfig
  image_gen: ImageGenToolConfig
  resolved_workspace_root: string
}

export async function fetchToolsConfig(
  signal?: AbortSignal,
): Promise<ToolsConfigResponse> {
  const response = await fetch('/api/tools', {
    signal,
    headers: {
      Accept: 'application/json',
    },
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as ToolsConfigResponse
}

export async function updateTerminalToolConfig(
  payload: TerminalToolConfig,
): Promise<ToolsConfigResponse> {
  const response = await fetch('/api/tools/terminal', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as ToolsConfigResponse
}

export async function updateFileToolsConfig(
  payload: FileToolsConfig,
): Promise<ToolsConfigResponse> {
  const response = await fetch('/api/tools/file', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as ToolsConfigResponse
}

export async function updateSSHToolConfig(
  payload: SSHToolConfig,
): Promise<ToolsConfigResponse> {
  const response = await fetch('/api/tools/ssh', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as ToolsConfigResponse
}

export async function updateImageGenToolConfig(
  payload: ImageGenToolConfig,
): Promise<ToolsConfigResponse> {
  const response = await fetch('/api/tools/image-gen', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as ToolsConfigResponse
}

export interface GroupChatSettings {
  default_mode: PersonaMode
  respond_all: boolean
  trigger_words: string[]
  max_delta_messages: number
}

export interface GroupItem {
  id: number
  title: string
  username: string | null
  is_forum: boolean
  session_count: number
  message_count: number
  primary_session_id: number | null
  updated_at: string
}

export interface GroupListResponse {
  total: number
  items: GroupItem[]
}

export interface GroupSessionSummary {
  id: number
  group_id: number
  topic_id: number
  title: string
  mode: PersonaMode
  provider: string | null
  model: string | null
  effective_provider: string
  effective_model: string
  message_count: number
  flow_cursor: number
  created_at: string
  updated_at: string
}

export interface GroupSessionListResponse {
  group_id: number
  total: number
  items: GroupSessionSummary[]
}

export interface GroupSessionDetailResponse extends GroupSessionSummary {
  messages: PrivateSessionMessage[]
}

export interface GroupSessionUpdatePayload {
  title?: string | null
  mode?: PersonaMode | null
  provider?: string | null
  model?: string | null
  reset_model?: boolean
}

export interface GroupSessionDeleteResponse {
  deleted_id: number
  next_session_id: number | null
}

export async function fetchGroupChatSettings(
  signal?: AbortSignal,
): Promise<GroupChatSettings> {
  const response = await fetch('/api/bot/group/settings', {
    signal,
    headers: {
      Accept: 'application/json',
    },
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as GroupChatSettings
}

export async function updateGroupChatSettings(
  payload: GroupChatSettings,
): Promise<GroupChatSettings> {
  const response = await fetch('/api/bot/group/settings', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as GroupChatSettings
}

export async function fetchGroups(
  signal?: AbortSignal,
): Promise<GroupListResponse> {
  const response = await fetch('/api/bot/group/groups', {
    signal,
    headers: {
      Accept: 'application/json',
    },
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as GroupListResponse
}

export async function fetchGroupSessions(
  groupId: number,
  signal?: AbortSignal,
): Promise<GroupSessionListResponse> {
  const response = await fetch(`/api/bot/group/groups/${groupId}/sessions`, {
    signal,
    headers: {
      Accept: 'application/json',
    },
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as GroupSessionListResponse
}

export async function fetchGroupSessionDetail(
  groupId: number,
  sessionId: number,
  signal?: AbortSignal,
): Promise<GroupSessionDetailResponse> {
  const response = await fetch(
    `/api/bot/group/groups/${groupId}/sessions/${sessionId}`,
    {
      signal,
      headers: {
        Accept: 'application/json',
      },
    },
  )

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as GroupSessionDetailResponse
}

export async function updateGroupSession(
  groupId: number,
  sessionId: number,
  payload: GroupSessionUpdatePayload,
): Promise<GroupSessionSummary> {
  const response = await fetch(
    `/api/bot/group/groups/${groupId}/sessions/${sessionId}`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    },
  )

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as GroupSessionSummary
}

export async function clearGroupSession(
  groupId: number,
  sessionId: number,
): Promise<GroupSessionSummary> {
  const response = await fetch(
    `/api/bot/group/groups/${groupId}/sessions/${sessionId}/clear`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/json',
      },
    },
  )

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as GroupSessionSummary
}

export async function deleteGroupSession(
  groupId: number,
  sessionId: number,
): Promise<GroupSessionDeleteResponse> {
  const response = await fetch(
    `/api/bot/group/groups/${groupId}/sessions/${sessionId}`,
    {
      method: 'DELETE',
      headers: {
        Accept: 'application/json',
      },
    },
  )

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as GroupSessionDeleteResponse
}

export interface CompactionSettings {
  enabled: boolean
  threshold_percent: number
  keep_recent_turns: number
}

export async function fetchCompactionSettings(
  signal?: AbortSignal,
): Promise<CompactionSettings> {
  const response = await fetch('/api/bot/compaction', {
    signal,
    headers: {
      Accept: 'application/json',
    },
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as CompactionSettings
}

export async function updateCompactionSettings(
  payload: CompactionSettings,
): Promise<CompactionSettings> {
  const response = await fetch('/api/bot/compaction', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  })

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response))
  }

  return (await response.json()) as CompactionSettings
}
