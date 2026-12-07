import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  Bot,
  Check,
  Eraser,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Trash2,
  User,
} from 'lucide-react'

import {
  activatePrivateSession,
  clearPrivateSession,
  createPrivateUserSession,
  deletePrivateSession,
  fetchModelsConfig,
  fetchPrivateChatSettings,
  fetchPrivateSessionDetail,
  fetchPrivateUsers,
  fetchPrivateUserSessions,
  updatePrivateChatSettings,
  updatePrivateSession,
} from '../api'
import type {
  ModelsConfigResponse,
  PersonaMode,
  PrivateChatSettings,
  PrivateSessionDetailResponse,
  PrivateSessionMessage,
  PrivateSessionMessagePart,
  PrivateSessionSummary,
  PrivateUserItem,
} from '../api'
import { CompactionSettingsCard } from './CompactionSettingsCard'

type LeftSelection = { kind: 'global' } | { kind: 'user'; userId: number }
type ConfirmAction = 'clear' | 'delete' | null

function getInitialChar(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return 'U'
  return trimmed.slice(0, 1).toUpperCase()
}

interface UserAvatarProps {
  userId: number
  fullName: string
  isSelected: boolean
  refreshVersion: number
}

function UserAvatar({
  userId,
  fullName,
  isSelected,
  refreshVersion,
}: UserAvatarProps) {
  const [failedVersion, setFailedVersion] = useState<number | null>(null)
  const showFallback = failedVersion === refreshVersion

  if (showFallback) {
    return (
      <div
        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[0.75rem] font-semibold ${
          isSelected
            ? 'bg-[var(--accent)] text-[var(--accent-contrast)]'
            : 'bg-[var(--bg-surface-secondary)] text-[var(--label-primary)]'
        }`}
      >
        {getInitialChar(fullName)}
      </div>
    )
  }

  const src =
    refreshVersion > 0
      ? `/api/bot/users/${userId}/avatar?refresh=true&v=${refreshVersion}`
      : `/api/bot/users/${userId}/avatar`

  return (
    <img
      src={src}
      alt={fullName}
      loading="lazy"
      onError={() => setFailedVersion(refreshVersion)}
      className={`h-8 w-8 shrink-0 rounded-full bg-[var(--bg-surface-secondary)] object-cover ${
        isSelected
          ? 'ring-2 ring-[var(--accent)] ring-offset-1 ring-offset-[var(--bg-surface)]'
          : ''
      }`}
    />
  )
}

function formatDateTime(value: string | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const pad = (n: number) => String(n).padStart(2, '0')
  const month = pad(date.getMonth() + 1)
  const day = pad(date.getDate())
  const hours = pad(date.getHours())
  const minutes = pad(date.getMinutes())
  return `${month}-${day} ${hours}:${minutes}`
}

function formatJsonValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

interface ExtractedUserContent {
  texts: string[]
  attachments: string[]
}

function extractUserPromptContent(content: unknown): ExtractedUserContent {
  const texts: string[] = []
  const attachments: string[] = []

  if (typeof content === 'string') {
    if (content.trim()) {
      texts.push(content)
    }
    return { texts, attachments }
  }

  if (!Array.isArray(content)) {
    if (content !== null && content !== undefined) {
      texts.push(formatJsonValue(content))
    }
    return { texts, attachments }
  }

  for (const item of content) {
    if (typeof item === 'string') {
      if (item.trim()) {
        texts.push(item)
      }
      continue
    }

    if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>
      if (typeof record.text === 'string' && record.text.trim()) {
        texts.push(record.text)
        continue
      }
      if (typeof record.content === 'string' && record.kind === 'text') {
        if (record.content.trim()) {
          texts.push(record.content)
        }
        continue
      }
      const mediaType =
        (typeof record.media_type === 'string' && record.media_type) ||
        (typeof record.mime_type === 'string' && record.mime_type) ||
        (typeof record.kind === 'string' && record.kind) ||
        'binary'
      attachments.push(`[附件: ${mediaType}]`)
    }
  }

  return { texts, attachments }
}

function formatSessionModelValue(
  provider: string | null,
  model: string | null,
): string {
  if (provider && model) {
    return `${provider}::${model}`
  }
  return ''
}

interface AppleSwitchProps {
  checked: boolean
  disabled?: boolean
  label: string
  onChange: (nextChecked: boolean) => void
}

function AppleSwitch({ checked, disabled, label, onChange }: AppleSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`apple-focus-ring relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border border-transparent p-0.5 transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
        checked ? 'bg-[var(--status-green)]' : 'bg-[var(--bg-surface-secondary)]'
      }`}
    >
      <span
        className={`pointer-events-none block h-5 w-5 rounded-full bg-[var(--accent-contrast)] shadow-sm transition-transform ${
          checked ? 'translate-x-5' : 'translate-x-0'
        }`}
      />
    </button>
  )
}

function parseSessionModelValue(
  value: string,
): { provider: string; model: string } | null {
  if (!value) return null
  const sepIndex = value.indexOf('::')
  if (sepIndex <= 0) return null
  const provider = value.slice(0, sepIndex)
  const model = value.slice(sepIndex + 2)
  if (!provider || !model) return null
  return { provider, model }
}

interface MessagePartViewProps {
  part: PrivateSessionMessagePart
}

function MessagePartView({ part }: MessagePartViewProps) {
  const partKind = part.part_kind ?? 'unknown'

  if (partKind === 'user-prompt') {
    const { texts, attachments } = extractUserPromptContent(part.content)
    return (
      <div className="space-y-2">
        {texts.length > 0 && (
          <div className="whitespace-pre-wrap break-words text-[0.8125rem] leading-relaxed text-[var(--label-primary)]">
            {texts.join('\n\n')}
          </div>
        )}
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {attachments.map((label, idx) => (
              <span
                key={`${label}-${idx}`}
                className="rounded-md border border-[var(--separator)] bg-[var(--bg-surface-secondary)] px-2 py-0.5 font-mono text-[0.6875rem] text-[var(--label-secondary)]"
              >
                {label}
              </span>
            ))}
          </div>
        )}
        {texts.length === 0 && attachments.length === 0 && (
          <div className="text-[0.75rem] italic text-[var(--label-tertiary)]">
            （空用户消息）
          </div>
        )}
      </div>
    )
  }

  if (partKind === 'text') {
    const text =
      typeof part.content === 'string'
        ? part.content
        : formatJsonValue(part.content)
    return (
      <div className="whitespace-pre-wrap break-words text-[0.8125rem] leading-relaxed text-[var(--label-primary)]">
        {text || '（空回复）'}
      </div>
    )
  }

  if (partKind === 'thinking') {
    const text =
      typeof part.content === 'string'
        ? part.content
        : formatJsonValue(part.content)
    return (
      <details className="rounded-lg border border-[var(--separator)] bg-[var(--bg-surface-secondary)]/70 px-3 py-2">
        <summary className="cursor-pointer select-none text-[0.75rem] font-medium text-[var(--label-secondary)]">
          思考过程
        </summary>
        <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-[0.75rem] leading-relaxed text-[var(--label-secondary)]">
          {text}
        </pre>
      </details>
    )
  }

  if (partKind === 'tool-call') {
    const toolName =
      typeof part.tool_name === 'string' && part.tool_name
        ? part.tool_name
        : 'tool'
    const argsText = formatJsonValue(part.args)
    return (
      <details className="rounded-lg border border-[var(--separator)] bg-[var(--bg-surface-secondary)]/70 px-3 py-2">
        <summary className="cursor-pointer select-none font-mono text-[0.75rem] text-[var(--label-secondary)]">
          调用工具: {toolName}
        </summary>
        {argsText && (
          <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-words font-mono text-[0.75rem] text-[var(--label-secondary)]">
            {argsText}
          </pre>
        )}
      </details>
    )
  }

  if (
    partKind === 'tool-return' ||
    partKind === 'retry-prompt' ||
    partKind === 'system-prompt'
  ) {
    const title =
      partKind === 'tool-return'
        ? `工具返回${typeof part.tool_name === 'string' && part.tool_name ? `: ${part.tool_name}` : ''}`
        : partKind === 'retry-prompt'
          ? '重试提示'
          : '系统提示'
    const bodyText = formatJsonValue(part.content)
    return (
      <details className="rounded-lg border border-[var(--separator)] bg-[var(--bg-surface-secondary)]/70 px-3 py-2">
        <summary className="cursor-pointer select-none text-[0.75rem] font-medium text-[var(--label-secondary)]">
          {title}
        </summary>
        {bodyText && (
          <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-words font-mono text-[0.75rem] text-[var(--label-secondary)]">
            {bodyText}
          </pre>
        )}
      </details>
    )
  }

  return (
    <details className="rounded-lg border border-[var(--separator)] bg-[var(--bg-surface-secondary)]/70 px-3 py-2">
      <summary className="cursor-pointer select-none font-mono text-[0.75rem] text-[var(--label-secondary)]">
        {partKind}
      </summary>
      <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-words font-mono text-[0.75rem] text-[var(--label-secondary)]">
        {formatJsonValue(part)}
      </pre>
    </details>
  )
}

interface MessageItemCardProps {
  message: PrivateSessionMessage
  index: number
}

function MessageItemCard({ message, index }: MessageItemCardProps) {
  const kind = message.kind ?? 'unknown'
  const isResponse = kind === 'response'
  const parts = Array.isArray(message.parts) ? message.parts : []
  const usage = message.usage
  const inTokens =
    usage && typeof usage.input_tokens === 'number' ? usage.input_tokens : null
  const outTokens =
    usage && typeof usage.output_tokens === 'number'
      ? usage.output_tokens
      : null

  return (
    <div
      className={`rounded-xl border border-[var(--separator)] p-3.5 ${
        isResponse
          ? 'bg-[var(--bg-surface)]'
          : 'bg-[var(--bg-surface-secondary)]/55'
      }`}
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[0.6875rem] font-medium ${
              isResponse
                ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                : 'bg-[var(--bg-surface-secondary)] text-[var(--label-primary)]'
            }`}
          >
            {isResponse ? (
              <Bot className="h-3 w-3" />
            ) : (
              <User className="h-3 w-3" />
            )}
            <span>{isResponse ? '助手' : '用户'}</span>
          </span>
          <span className="font-mono text-[0.6875rem] text-[var(--label-tertiary)]">
            #{index + 1}
          </span>
          {isResponse && message.model_name && (
            <span className="rounded-md bg-[var(--bg-surface-secondary)] px-1.5 py-0.5 font-mono text-[0.6875rem] text-[var(--label-secondary)]">
              {message.model_name}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 font-mono text-[0.6875rem] tabular-nums text-[var(--label-tertiary)]">
          {isResponse && (inTokens !== null || outTokens !== null) && (
            <span>
              {inTokens ?? 0} in / {outTokens ?? 0} out
            </span>
          )}
          {message.timestamp && (
            <span>{formatDateTime(message.timestamp)}</span>
          )}
        </div>
      </div>

      {parts.length > 0 ? (
        <div className="space-y-2">
          {parts.map((part, partIdx) => (
            <MessagePartView key={partIdx} part={part} />
          ))}
        </div>
      ) : (
        <pre className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-[0.75rem] text-[var(--label-secondary)]">
          {formatJsonValue(message)}
        </pre>
      )}
    </div>
  )
}

export function PrivateChatPanel() {
  const [users, setUsers] = useState<PrivateUserItem[]>([])
  const [usersLoading, setUsersLoading] = useState<boolean>(true)
  const [usersRefreshing, setUsersRefreshing] = useState<boolean>(false)
  const [usersError, setUsersError] = useState<string | null>(null)
  const [userQuery, setUserQuery] = useState<string>('')
  const [avatarRefreshVersion, setAvatarRefreshVersion] = useState<number>(0)

  const [modelsConfig, setModelsConfig] =
    useState<ModelsConfigResponse | null>(null)
  const [privateSettings, setPrivateSettings] =
    useState<PrivateChatSettings | null>(null)
  const [settingsLoading, setSettingsLoading] = useState<boolean>(true)
  const [settingsSaving, setSettingsSaving] = useState<boolean>(false)
  const [settingsNotice, setSettingsNotice] = useState<{
    kind: 'ok' | 'err'
    text: string
  } | null>(null)

  const [selection, setSelection] = useState<LeftSelection>({ kind: 'global' })

  const [sessions, setSessions] = useState<PrivateSessionSummary[]>([])
  const [sessionsLoading, setSessionsLoading] = useState<boolean>(false)
  const [sessionsRefreshing, setSessionsRefreshing] = useState<boolean>(false)
  const [sessionsError, setSessionsError] = useState<string | null>(null)
  const [creatingSession, setCreatingSession] = useState<boolean>(false)

  const [selectedSessionId, setSelectedSessionId] = useState<number | null>(
    null,
  )
  const [sessionDetail, setSessionDetail] =
    useState<PrivateSessionDetailResponse | null>(null)
  const [detailLoading, setDetailLoading] = useState<boolean>(false)
  const [detailRefreshing, setDetailRefreshing] = useState<boolean>(false)
  const [detailError, setDetailError] = useState<string | null>(null)

  const [titleDraft, setTitleDraft] = useState<string>('')
  const [mutating, setMutating] = useState<boolean>(false)
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>(null)
  const [actionNotice, setActionNotice] = useState<{
    kind: 'ok' | 'err'
    text: string
  } | null>(null)

  const usersAbortRef = useRef<AbortController | null>(null)
  const sessionsAbortRef = useRef<AbortController | null>(null)
  const detailAbortRef = useRef<AbortController | null>(null)

  const loadUsers = useCallback(async (isRefresh = false) => {
    usersAbortRef.current?.abort()
    const controller = new AbortController()
    usersAbortRef.current = controller

    if (isRefresh) {
      setUsersRefreshing(true)
    }

    try {
      const data = await fetchPrivateUsers(controller.signal)
      setUsers(data.items)
      setUsersError(null)
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return
      }
      const message =
        err instanceof Error ? err.message : '无法加载私聊用户列表'
      setUsersError(message)
    } finally {
      if (usersAbortRef.current === controller) {
        setUsersLoading(false)
        setUsersRefreshing(false)
      }
    }
  }, [])

  useEffect(() => {
    const usersController = new AbortController()
    const modelsController = new AbortController()
    const settingsController = new AbortController()
    usersAbortRef.current = usersController

    fetchPrivateUsers(usersController.signal)
      .then((data) => {
        setUsers(data.items)
        setUsersError(null)
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return
        }
        const message =
          err instanceof Error ? err.message : '无法加载私聊用户列表'
        setUsersError(message)
      })
      .finally(() => {
        if (usersAbortRef.current === usersController) {
          setUsersLoading(false)
        }
      })

    fetchModelsConfig(modelsController.signal)
      .then((data) => {
        setModelsConfig(data)
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return
        }
      })

    fetchPrivateChatSettings(settingsController.signal)
      .then((data) => {
        setPrivateSettings(data)
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return
        }
        const message =
          err instanceof Error ? err.message : '无法加载私聊全局设置'
        setSettingsNotice({ kind: 'err', text: message })
      })
      .finally(() => {
        setSettingsLoading(false)
      })

    return () => {
      usersAbortRef.current?.abort()
      sessionsAbortRef.current?.abort()
      detailAbortRef.current?.abort()
      modelsController.abort()
      settingsController.abort()
    }
  }, [])

  const loadSessionDetail = useCallback(
    async (userId: number, sessionId: number, isRefresh = false) => {
      detailAbortRef.current?.abort()
      const controller = new AbortController()
      detailAbortRef.current = controller

      if (isRefresh) {
        setDetailRefreshing(true)
      } else {
        setDetailLoading(true)
      }
      setDetailError(null)

      try {
        const detail = await fetchPrivateSessionDetail(
          userId,
          sessionId,
          controller.signal,
        )
        setSessionDetail(detail)
        setTitleDraft(detail.title)
        setConfirmAction(null)
        setDetailError(null)
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return
        }
        const message =
          err instanceof Error ? err.message : '无法加载会话详情'
        setDetailError(message)
      } finally {
        if (detailAbortRef.current === controller) {
          setDetailLoading(false)
          setDetailRefreshing(false)
        }
      }
    },
    [],
  )

  const loadUserSessions = useCallback(
    async (
      userId: number,
      options?: { preferredSessionId?: number | null; isRefresh?: boolean },
    ) => {
      sessionsAbortRef.current?.abort()
      const controller = new AbortController()
      sessionsAbortRef.current = controller

      if (options?.isRefresh) {
        setSessionsRefreshing(true)
      } else {
        setSessionsLoading(true)
      }
      setSessionsError(null)

      try {
        const data = await fetchPrivateUserSessions(userId, controller.signal)
        if (sessionsAbortRef.current !== controller) {
          return
        }
        setSessions(data.items)

        const preferredId = options?.preferredSessionId
        let nextTarget: PrivateSessionSummary | undefined
        if (preferredId !== undefined && preferredId !== null) {
          nextTarget = data.items.find((item) => item.id === preferredId)
        }
        if (!nextTarget) {
          nextTarget =
            data.items.find((item) => item.is_active) ?? data.items[0]
        }

        if (nextTarget) {
          setSelectedSessionId(nextTarget.id)
          void loadSessionDetail(userId, nextTarget.id)
        } else {
          detailAbortRef.current?.abort()
          setSelectedSessionId(null)
          setSessionDetail(null)
          setTitleDraft('')
          setDetailLoading(false)
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return
        }
        const message =
          err instanceof Error ? err.message : '无法加载会话列表'
        setSessionsError(message)
      } finally {
        if (sessionsAbortRef.current === controller) {
          setSessionsLoading(false)
          setSessionsRefreshing(false)
        }
      }
    },
    [loadSessionDetail],
  )

  const handleUpdatePrivateSettings = useCallback(
    async (patch: Partial<PrivateChatSettings>, savedText: string) => {
      if (!privateSettings || settingsSaving) return
      const nextPayload: PrivateChatSettings = {
        ...privateSettings,
        ...patch,
      }
      setSettingsSaving(true)
      setSettingsNotice(null)
      try {
        const updated = await updatePrivateChatSettings(nextPayload)
        setPrivateSettings(updated)
        setSettingsNotice({ kind: 'ok', text: savedText })
      } catch (err) {
        const message =
          err instanceof Error ? err.message : '保存私聊全局设置失败'
        setSettingsNotice({ kind: 'err', text: message })
      } finally {
        setSettingsSaving(false)
      }
    },
    [privateSettings, settingsSaving],
  )

  const handleSelectGlobal = useCallback(() => {
    sessionsAbortRef.current?.abort()
    detailAbortRef.current?.abort()
    setSelection({ kind: 'global' })
    setSessions([])
    setSessionsError(null)
    setSelectedSessionId(null)
    setSessionDetail(null)
    setDetailError(null)
    setConfirmAction(null)
    setActionNotice(null)
  }, [])

  const handleSelectUser = useCallback(
    (userId: number) => {
      setSelection({ kind: 'user', userId })
      setSessions([])
      setSelectedSessionId(null)
      setSessionDetail(null)
      setTitleDraft('')
      setConfirmAction(null)
      setActionNotice(null)
      void loadUserSessions(userId)
    },
    [loadUserSessions],
  )

  const handleSelectSession = useCallback(
    (sessionId: number) => {
      if (selection.kind !== 'user') return
      setSelectedSessionId(sessionId)
      setConfirmAction(null)
      setActionNotice(null)
      void loadSessionDetail(selection.userId, sessionId)
    },
    [loadSessionDetail, selection],
  )

  const syncSessionSummary = useCallback((summary: PrivateSessionSummary) => {
    setSessions((prev) =>
      prev.map((item) => {
        if (item.id === summary.id) {
          return summary
        }
        if (summary.is_active && item.is_active) {
          return { ...item, is_active: false }
        }
        return item
      }),
    )
    setSessionDetail((prev) =>
      prev && prev.id === summary.id ? { ...prev, ...summary } : prev,
    )
  }, [])

  const handleCreateSession = useCallback(async () => {
    if (selection.kind !== 'user' || creatingSession) return
    const targetUserId = selection.userId
    setCreatingSession(true)
    setActionNotice(null)
    try {
      const created = await createPrivateUserSession(targetUserId, {})
      await loadUserSessions(targetUserId, {
        preferredSessionId: created.id,
        isRefresh: true,
      })
      void loadUsers(true)
      setActionNotice({
        kind: 'ok',
        text: `已创建会话 #${created.id}`,
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : '创建会话失败'
      setActionNotice({ kind: 'err', text: message })
    } finally {
      setCreatingSession(false)
    }
  }, [creatingSession, loadUserSessions, loadUsers, selection])

  const handleSaveTitle = useCallback(async () => {
    if (
      selection.kind !== 'user' ||
      !sessionDetail ||
      mutating
    ) {
      return
    }
    const trimmed = titleDraft.trim()
    if (!trimmed || trimmed === sessionDetail.title) {
      return
    }
    setMutating(true)
    setActionNotice(null)
    try {
      const updated = await updatePrivateSession(
        selection.userId,
        sessionDetail.id,
        { title: trimmed },
      )
      syncSessionSummary(updated)
      setTitleDraft(updated.title)
      setActionNotice({ kind: 'ok', text: '标题已保存' })
    } catch (err) {
      const message = err instanceof Error ? err.message : '保存标题失败'
      setActionNotice({ kind: 'err', text: message })
    } finally {
      setMutating(false)
    }
  }, [mutating, selection, sessionDetail, syncSessionSummary, titleDraft])

  const handleChangeMode = useCallback(
    async (mode: PersonaMode) => {
      if (
        selection.kind !== 'user' ||
        !sessionDetail ||
        sessionDetail.mode === mode ||
        mutating
      ) {
        return
      }
      setMutating(true)
      setActionNotice(null)
      try {
        const updated = await updatePrivateSession(
          selection.userId,
          sessionDetail.id,
          { mode },
        )
        syncSessionSummary(updated)
        setActionNotice({
          kind: 'ok',
          text: `已切换为 ${mode === 'agent' ? 'Agent' : 'Chat'} 模式`,
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : '切换模式失败'
        setActionNotice({ kind: 'err', text: message })
      } finally {
        setMutating(false)
      }
    },
    [mutating, selection, sessionDetail, syncSessionSummary],
  )

  const handleChangeModel = useCallback(
    async (rawValue: string) => {
      if (selection.kind !== 'user' || !sessionDetail || mutating) {
        return
      }
      setMutating(true)
      setActionNotice(null)
      try {
        const parsed = parseSessionModelValue(rawValue)
        const updated = parsed
          ? await updatePrivateSession(selection.userId, sessionDetail.id, {
              provider: parsed.provider,
              model: parsed.model,
            })
          : await updatePrivateSession(selection.userId, sessionDetail.id, {
              reset_model: true,
            })
        syncSessionSummary(updated)
        void loadUsers(true)
        setActionNotice({
          kind: 'ok',
          text: parsed
            ? `会话模型已设为 ${parsed.provider} / ${parsed.model}`
            : '已恢复跟随全局默认模型',
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : '更新模型失败'
        setActionNotice({ kind: 'err', text: message })
      } finally {
        setMutating(false)
      }
    },
    [loadUsers, mutating, selection, sessionDetail, syncSessionSummary],
  )

  const handleActivateSession = useCallback(async () => {
    if (
      selection.kind !== 'user' ||
      !sessionDetail ||
      sessionDetail.is_active ||
      mutating
    ) {
      return
    }
    setMutating(true)
    setActionNotice(null)
    try {
      const activated = await activatePrivateSession(
        selection.userId,
        sessionDetail.id,
      )
      syncSessionSummary(activated)
      void loadUsers(true)
      setActionNotice({
        kind: 'ok',
        text: `已设为当前活跃会话 (#${activated.id})`,
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : '设为当前会话失败'
      setActionNotice({ kind: 'err', text: message })
    } finally {
      setMutating(false)
    }
  }, [loadUsers, mutating, selection, sessionDetail, syncSessionSummary])

  const handleClearSession = useCallback(async () => {
    if (selection.kind !== 'user' || !sessionDetail || mutating) {
      return
    }
    if (confirmAction !== 'clear') {
      setConfirmAction('clear')
      return
    }
    setMutating(true)
    setActionNotice(null)
    try {
      const cleared = await clearPrivateSession(
        selection.userId,
        sessionDetail.id,
      )
      syncSessionSummary(cleared)
      setSessionDetail((prev) =>
        prev && prev.id === cleared.id
          ? { ...prev, ...cleared, messages: [] }
          : prev,
      )
      setConfirmAction(null)
      void loadUsers(true)
      setActionNotice({ kind: 'ok', text: '已清空当前会话上下文' })
    } catch (err) {
      const message = err instanceof Error ? err.message : '清空上下文失败'
      setActionNotice({ kind: 'err', text: message })
    } finally {
      setMutating(false)
    }
  }, [confirmAction, loadUsers, mutating, selection, sessionDetail, syncSessionSummary])

  const handleDeleteSession = useCallback(async () => {
    if (selection.kind !== 'user' || !sessionDetail || mutating) {
      return
    }
    if (confirmAction !== 'delete') {
      setConfirmAction('delete')
      return
    }
    const targetUserId = selection.userId
    const targetSessionId = sessionDetail.id
    setMutating(true)
    setActionNotice(null)
    try {
      const result = await deletePrivateSession(targetUserId, targetSessionId)
      setConfirmAction(null)
      await loadUserSessions(targetUserId, {
        preferredSessionId: result.next_active_id,
        isRefresh: true,
      })
      void loadUsers(true)
      setActionNotice({
        kind: 'ok',
        text: `已删除会话 #${result.deleted_id}`,
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : '删除会话失败'
      setActionNotice({ kind: 'err', text: message })
    } finally {
      setMutating(false)
    }
  }, [confirmAction, loadUserSessions, loadUsers, mutating, selection, sessionDetail])

  const filteredUsers = useMemo(() => {
    const q = userQuery.trim().toLowerCase()
    if (!q) return users
    return users.filter((item) => {
      const matchName = item.full_name.toLowerCase().includes(q)
      const matchUsername = item.username?.toLowerCase().includes(q) ?? false
      const matchId = String(item.id).includes(q)
      return matchName || matchUsername || matchId
    })
  }, [userQuery, users])

  const currentModelValue = useMemo(() => {
    if (!sessionDetail) return ''
    return formatSessionModelValue(sessionDetail.provider, sessionDetail.model)
  }, [sessionDetail])

  const hasFallbackModelOption = useMemo(() => {
    if (!sessionDetail?.provider || !sessionDetail?.model) return false
    const matched = modelsConfig?.providers.find(
      (p) => p.name === sessionDetail.provider,
    )
    return !(matched && matched.models.includes(sessionDetail.model))
  }, [modelsConfig, sessionDetail])

  const isTitleDirty = useMemo(() => {
    if (!sessionDetail) return false
    const trimmed = titleDraft.trim()
    return trimmed.length > 0 && trimmed !== sessionDetail.title
  }, [sessionDetail, titleDraft])

  const gridClass =
    selection.kind === 'global'
      ? 'lg:grid-cols-[17.5rem_minmax(0,1fr)]'
      : 'lg:grid-cols-[16.5rem_17rem_minmax(0,1fr)]'

  return (
    <section
      className={`apple-card grid min-h-[34rem] grid-cols-1 overflow-hidden lg:h-[calc(100vh-11.5rem)] ${gridClass}`}
    >
      {/* Column 1: Global Settings entry + User list */}
      <div className="flex min-h-0 flex-col border-b border-[var(--separator)] lg:border-b-0 lg:border-r">
        <div className="flex items-center justify-between border-b border-[var(--separator)] px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="text-[0.875rem] font-semibold text-[var(--label-primary)]">
              用户列表
            </span>
            <span className="rounded-full bg-[var(--bg-surface-secondary)] px-2 py-0.5 font-mono text-[0.6875rem] tabular-nums text-[var(--label-secondary)]">
              {users.length}
            </span>
          </div>

          <button
            type="button"
            onClick={() => {
              setAvatarRefreshVersion((v) => v + 1)
              void loadUsers(true)
            }}
            disabled={usersRefreshing}
            className="apple-btn-secondary apple-focus-ring h-7 px-2.5 text-[0.75rem]"
          >
            <RefreshCw
              className={`h-3 w-3 text-[var(--accent)] ${
                usersRefreshing ? 'animate-spin' : ''
              }`}
            />
            <span>刷新</span>
          </button>
        </div>

        <div className="border-b border-[var(--separator)] p-3">
          <div className="relative flex items-center">
            <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--label-tertiary)]" />
            <input
              type="text"
              value={userQuery}
              onChange={(e) => setUserQuery(e.target.value)}
              placeholder="搜索名称、@username 或 ID"
              className="apple-input py-1.5 pl-8 pr-3 text-[0.8125rem]"
            />
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {/* Pinned item 1: Global private chat settings */}
          <button
            type="button"
            onClick={handleSelectGlobal}
            className={`apple-focus-ring flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors ${
              selection.kind === 'global'
                ? 'bg-[var(--accent-soft)] text-[var(--label-primary)]'
                : 'hover:bg-[var(--bg-surface-hover)]'
            }`}
          >
            <div
              className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${
                selection.kind === 'global'
                  ? 'bg-[var(--accent)] text-[var(--accent-contrast)]'
                  : 'bg-[var(--bg-surface-secondary)] text-[var(--label-primary)]'
              }`}
            >
              <SlidersHorizontal className="h-4 w-4" />
            </div>

            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="truncate text-[0.8125rem] font-semibold text-[var(--label-primary)]">
                全局设置
              </div>
              <div className="truncate text-[0.75rem] text-[var(--label-secondary)]">
                私聊全局默认配置
              </div>
            </div>
          </button>

          <div className="my-2 border-b border-[var(--separator)]" />

          {usersError ? (
            <div className="apple-inset m-1 border-[var(--status-red)]/35 bg-[var(--status-red-soft)] p-3">
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-red)]" />
                <span className="break-words text-[0.75rem] text-[var(--status-red)]">
                  {usersError}
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setAvatarRefreshVersion((v) => v + 1)
                  void loadUsers(true)
                }}
                className="apple-btn-secondary apple-focus-ring mt-2.5 h-7 px-2.5 text-[0.75rem]"
              >
                重试
              </button>
            </div>
          ) : usersLoading ? (
            <div className="px-3 py-6 text-[0.8125rem] text-[var(--label-tertiary)]">
              正在加载用户列表...
            </div>
          ) : filteredUsers.length === 0 ? (
            <div className="px-3 py-8 text-center text-[0.8125rem] text-[var(--label-tertiary)]">
              {userQuery.trim() ? '没有匹配的用户' : '暂无私聊用户'}
            </div>
          ) : (
            <div className="space-y-1">
              {filteredUsers.map((item) => {
                const isSelected =
                  selection.kind === 'user' && selection.userId === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleSelectUser(item.id)}
                    className={`apple-focus-ring flex w-full items-start gap-3 rounded-xl px-3 py-2.5 text-left transition-colors ${
                      isSelected
                        ? 'bg-[var(--accent-soft)] text-[var(--label-primary)]'
                        : 'hover:bg-[var(--bg-surface-hover)]'
                    }`}
                  >
                    <UserAvatar
                      userId={item.id}
                      fullName={item.full_name}
                      isSelected={isSelected}
                      refreshVersion={avatarRefreshVersion}
                    />

                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-[0.8125rem] font-medium text-[var(--label-primary)]">
                          {item.full_name}
                        </span>
                        {item.is_admin && (
                          <span className="shrink-0 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--accent)]">
                            管理员
                          </span>
                        )}
                      </div>

                      <div className="flex items-center justify-between gap-2 font-mono text-[0.75rem] text-[var(--label-secondary)]">
                        <span className="truncate">
                          {item.username ? `@${item.username}` : `ID ${item.id}`}
                        </span>
                        {item.has_session && (
                          <span className="shrink-0 tabular-nums text-[var(--label-tertiary)]">
                            {item.message_count} 条
                          </span>
                        )}
                      </div>
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      </div>

      {/* Column 2 (only when a user is selected): Session list */}
      {selection.kind === 'user' && (
        <div className="flex min-h-0 flex-col border-b border-[var(--separator)] lg:border-b-0 lg:border-r">
          <div className="flex items-center justify-between border-b border-[var(--separator)] px-4 py-3">
            <div className="flex items-center gap-2">
              <span className="text-[0.875rem] font-semibold text-[var(--label-primary)]">
                会话列表
              </span>
              <span className="rounded-full bg-[var(--bg-surface-secondary)] px-2 py-0.5 font-mono text-[0.6875rem] tabular-nums text-[var(--label-secondary)]">
                {sessions.length}
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleCreateSession()}
                disabled={creatingSession}
                className="apple-btn-primary apple-focus-ring h-7 px-2.5 text-[0.75rem]"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>新建</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  void loadUserSessions(selection.userId, {
                    preferredSessionId: selectedSessionId,
                    isRefresh: true,
                  })
                }
                disabled={sessionsRefreshing}
                aria-label="刷新会话列表"
                className="apple-btn-secondary apple-focus-ring h-7 w-7 p-0"
              >
                <RefreshCw
                  className={`h-3 w-3 text-[var(--accent)] ${
                    sessionsRefreshing ? 'animate-spin' : ''
                  }`}
                />
              </button>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {sessionsError ? (
              <div className="apple-inset m-1 border-[var(--status-red)]/35 bg-[var(--status-red-soft)] p-3">
                <div className="flex items-start gap-2">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-red)]" />
                  <span className="break-words text-[0.75rem] text-[var(--status-red)]">
                    {sessionsError}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    void loadUserSessions(selection.userId, { isRefresh: true })
                  }
                  className="apple-btn-secondary apple-focus-ring mt-2.5 h-7 px-2.5 text-[0.75rem]"
                >
                  重试
                </button>
              </div>
            ) : sessionsLoading ? (
              <div className="px-3 py-6 text-[0.8125rem] text-[var(--label-tertiary)]">
                正在加载会话列表...
              </div>
            ) : sessions.length === 0 ? (
              <div className="flex flex-col items-center justify-center px-3 py-10 text-center">
                <div className="mb-2.5 flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--bg-surface-secondary)] text-[var(--label-tertiary)]">
                  <MessageSquare className="h-4 w-4" />
                </div>
                <div className="text-[0.8125rem] text-[var(--label-tertiary)]">
                  该用户暂无私聊会话
                </div>
              </div>
            ) : (
              <div className="space-y-1">
                {sessions.map((item) => {
                  const isSelected = selectedSessionId === item.id
                  const hasModelOverride = Boolean(item.provider && item.model)
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleSelectSession(item.id)}
                      className={`apple-focus-ring w-full rounded-xl px-3 py-2.5 text-left transition-colors ${
                        isSelected
                          ? 'bg-[var(--accent-soft)] text-[var(--label-primary)]'
                          : 'hover:bg-[var(--bg-surface-hover)]'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="line-clamp-1 text-[0.8125rem] font-medium text-[var(--label-primary)]">
                          {item.title}
                        </span>
                        {item.is_active && (
                          <span className="shrink-0 rounded-full bg-[var(--status-green-soft)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--status-green)]">
                            当前
                          </span>
                        )}
                      </div>

                      <div className="mt-1.5 flex items-center justify-between gap-2 text-[0.6875rem]">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono text-[var(--label-tertiary)]">
                            #{item.id}
                          </span>
                          <span
                            className={`rounded-md px-1.5 py-0.5 font-medium ${
                              item.mode === 'agent'
                                ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                                : 'bg-[var(--bg-surface-secondary)] text-[var(--label-secondary)]'
                            }`}
                          >
                            {item.mode === 'agent' ? 'Agent' : 'Chat'}
                          </span>
                        </div>
                        <span className="font-mono tabular-nums text-[var(--label-tertiary)]">
                          {item.message_count} 条
                        </span>
                      </div>

                      <div className="mt-1 flex items-center justify-between gap-2 font-mono text-[0.6875rem] text-[var(--label-tertiary)]">
                        <span className="truncate">
                          {hasModelOverride
                            ? `${item.provider} / ${item.model}`
                            : '默认模型'}
                        </span>
                        <span className="shrink-0 tabular-nums">
                          {formatDateTime(item.updated_at)}
                        </span>
                      </div>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Right column: Global settings OR Session detail + history */}
      {selection.kind === 'global' ? (
        <div className="min-h-0 overflow-y-auto bg-[var(--bg-inset)] p-6">
          <div className="mx-auto max-w-2xl space-y-5">
            <div>
              <h2 className="text-[1.0625rem] font-semibold tracking-tight text-[var(--label-primary)]">
                私聊全局设置
              </h2>
              <p className="mt-1 text-[0.8125rem] text-[var(--label-secondary)]">
                管理所有私聊会话的默认行为与全局策略，未单独覆写的会话将继承此处配置。
              </p>
            </div>

            {settingsNotice && (
              <div
                className={`rounded-xl border px-3.5 py-2 text-[0.75rem] ${
                  settingsNotice.kind === 'err'
                    ? 'border-[var(--status-red)]/35 bg-[var(--status-red-soft)] text-[var(--status-red)]'
                    : 'border-[var(--status-green)]/30 bg-[var(--status-green-soft)] text-[var(--status-green)]'
                }`}
              >
                {settingsNotice.text}
              </div>
            )}

            <div className="apple-inset divide-y divide-[var(--separator)] overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                <div>
                  <div className="text-[0.8125rem] font-medium text-[var(--label-primary)]">
                    全局默认模型
                  </div>
                  <div className="mt-0.5 text-[0.75rem] text-[var(--label-secondary)]">
                    未在会话内单独指定模型时使用的提供商与模型（在「模型」页配置）
                  </div>
                </div>
                <span className="rounded-lg bg-[var(--bg-surface-secondary)] px-2.5 py-1 font-mono text-[0.75rem] text-[var(--label-primary)]">
                  {modelsConfig
                    ? `${modelsConfig.default_provider} / ${modelsConfig.default_model}`
                    : '加载中...'}
                </span>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                <div>
                  <div className="text-[0.8125rem] font-medium text-[var(--label-primary)]">
                    流式草稿
                  </div>
                  <div className="mt-0.5 text-[0.75rem] text-[var(--label-secondary)]">
                    开启后回复生成期间实时推送 Telegram 流式草稿，关闭则等待完整回复后直接发送
                  </div>
                </div>
                {privateSettings ? (
                  <AppleSwitch
                    checked={privateSettings.stream_draft}
                    disabled={settingsSaving}
                    label="切换流式草稿"
                    onChange={(nextChecked) =>
                      void handleUpdatePrivateSettings(
                        { stream_draft: nextChecked },
                        nextChecked ? '已开启流式草稿' : '已关闭流式草稿',
                      )
                    }
                  />
                ) : (
                  <span className="text-[0.75rem] text-[var(--label-tertiary)]">
                    {settingsLoading ? '加载中...' : '未加载'}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                <div>
                  <div className="text-[0.8125rem] font-medium text-[var(--label-primary)]">
                    新建会话默认模式
                  </div>
                  <div className="mt-0.5 text-[0.75rem] text-[var(--label-secondary)]">
                    控制私聊新会话初始化时默认使用 Chat 还是 Agent 模式
                  </div>
                </div>
                {privateSettings ? (
                  <div className="inline-flex rounded-lg bg-[var(--bg-surface-secondary)] p-0.5">
                    {(['chat', 'agent'] as const).map((modeOption) => {
                      const active = privateSettings.default_mode === modeOption
                      return (
                        <button
                          key={modeOption}
                          type="button"
                          disabled={settingsSaving}
                          onClick={() => {
                            if (active) return
                            void handleUpdatePrivateSettings(
                              { default_mode: modeOption },
                              `新建会话默认模式已设为 ${
                                modeOption === 'agent' ? 'Agent' : 'Chat'
                              }`,
                            )
                          }}
                          className={`apple-focus-ring rounded-md px-2.5 py-1 text-[0.75rem] font-medium transition-colors ${
                            active
                              ? 'bg-[var(--bg-surface)] text-[var(--label-primary)] shadow-sm'
                              : 'text-[var(--label-secondary)] hover:text-[var(--label-primary)]'
                          }`}
                        >
                          {modeOption === 'agent' ? 'Agent' : 'Chat'}
                        </button>
                      )
                    })}
                  </div>
                ) : (
                  <span className="text-[0.75rem] text-[var(--label-tertiary)]">
                    {settingsLoading ? '加载中...' : '未加载'}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                <div>
                  <div className="text-[0.8125rem] font-medium text-[var(--label-primary)]">
                    自动生成会话标题
                  </div>
                  <div className="mt-0.5 text-[0.75rem] text-[var(--label-secondary)]">
                    首轮对话完成后自动概括并更新默认会话标题
                  </div>
                </div>
                {privateSettings ? (
                  <AppleSwitch
                    checked={privateSettings.auto_title}
                    disabled={settingsSaving}
                    label="切换自动生成会话标题"
                    onChange={(nextChecked) =>
                      void handleUpdatePrivateSettings(
                        { auto_title: nextChecked },
                        nextChecked
                          ? '已开启自动生成会话标题'
                          : '已关闭自动生成会话标题',
                      )
                    }
                  />
                ) : (
                  <span className="text-[0.75rem] text-[var(--label-tertiary)]">
                    {settingsLoading ? '加载中...' : '未加载'}
                  </span>
                )}
              </div>
            </div>

            <CompactionSettingsCard />
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-col bg-[var(--bg-inset)]">
          {detailError ? (
            <div className="p-6">
              <div className="apple-inset border-[var(--status-red)]/35 bg-[var(--status-red-soft)] p-4">
                <div className="flex items-start gap-2">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-red)]" />
                  <span className="break-words text-[0.8125rem] text-[var(--status-red)]">
                    {detailError}
                  </span>
                </div>
                {selectedSessionId !== null && (
                  <button
                    type="button"
                    onClick={() =>
                      void loadSessionDetail(
                        selection.userId,
                        selectedSessionId,
                        true,
                      )
                    }
                    className="apple-btn-secondary apple-focus-ring mt-3 h-7 px-2.5 text-[0.75rem]"
                  >
                    重试
                  </button>
                )}
              </div>
            </div>
          ) : detailLoading ? (
            <div className="flex flex-1 items-center justify-center p-6 text-[0.8125rem] text-[var(--label-tertiary)]">
              正在加载会话详情...
            </div>
          ) : !sessionDetail ? (
            <div className="flex flex-1 items-center justify-center p-6 text-[0.8125rem] text-[var(--label-tertiary)]">
              选择左侧会话查看设置与历史消息
            </div>
          ) : (
            <>
              {/* Top header: Title edit + primary actions */}
              <div className="border-b border-[var(--separator)] bg-[var(--bg-surface)] px-5 py-3.5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="shrink-0 font-mono text-[0.75rem] text-[var(--label-tertiary)]">
                      #{sessionDetail.id}
                    </span>
                    <input
                      type="text"
                      value={titleDraft}
                      onChange={(e) => setTitleDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && isTitleDirty) {
                          e.preventDefault()
                          void handleSaveTitle()
                        }
                      }}
                      placeholder="会话标题"
                      maxLength={120}
                      className="apple-input max-w-sm py-1 text-[0.875rem] font-medium"
                    />
                    <button
                      type="button"
                      onClick={() => void handleSaveTitle()}
                      disabled={!isTitleDirty || mutating}
                      className="apple-btn-secondary apple-focus-ring h-7 shrink-0 px-2.5 text-[0.75rem]"
                    >
                      <Check className="h-3.5 w-3.5" />
                      <span>保存标题</span>
                    </button>
                    {sessionDetail.is_active && (
                      <span className="shrink-0 rounded-full bg-[var(--status-green-soft)] px-2.5 py-0.5 text-[0.6875rem] font-medium text-[var(--status-green)]">
                        当前会话
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {!sessionDetail.is_active && (
                      <button
                        type="button"
                        onClick={() => void handleActivateSession()}
                        disabled={mutating}
                        className="apple-btn-primary apple-focus-ring h-7 px-2.5 text-[0.75rem]"
                      >
                        设为当前
                      </button>
                    )}

                    {confirmAction === 'clear' ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => void handleClearSession()}
                          disabled={mutating}
                          className="apple-focus-ring inline-flex h-7 items-center gap-1 rounded-lg bg-[var(--status-red)] px-2.5 text-[0.75rem] font-medium text-[var(--accent-contrast)]"
                        >
                          确认清空
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmAction(null)}
                          disabled={mutating}
                          className="apple-btn-secondary apple-focus-ring h-7 px-2 text-[0.75rem]"
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleClearSession()}
                        disabled={mutating}
                        className="apple-btn-secondary apple-focus-ring h-7 px-2.5 text-[0.75rem]"
                      >
                        <Eraser className="h-3.5 w-3.5" />
                        <span>清空上下文</span>
                      </button>
                    )}

                    {confirmAction === 'delete' ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => void handleDeleteSession()}
                          disabled={mutating}
                          className="apple-focus-ring inline-flex h-7 items-center gap-1 rounded-lg bg-[var(--status-red)] px-2.5 text-[0.75rem] font-medium text-[var(--accent-contrast)]"
                        >
                          确认删除
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmAction(null)}
                          disabled={mutating}
                          className="apple-btn-secondary apple-focus-ring h-7 px-2 text-[0.75rem]"
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleDeleteSession()}
                        disabled={mutating}
                        className="apple-btn-secondary apple-focus-ring h-7 px-2.5 text-[0.75rem] text-[var(--status-red)]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        <span>删除</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() =>
                        void loadSessionDetail(
                          selection.userId,
                          sessionDetail.id,
                          true,
                        )
                      }
                      disabled={detailRefreshing}
                      aria-label="刷新会话详情"
                      className="apple-btn-secondary apple-focus-ring h-7 w-7 p-0"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 text-[var(--accent)] ${
                          detailRefreshing ? 'animate-spin' : ''
                        }`}
                      />
                    </button>
                  </div>
                </div>

                {/* Settings strip: mode segmented control + model selector */}
                <div className="apple-inset mt-3 flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
                  <div className="flex items-center gap-2.5">
                    <span className="text-[0.75rem] font-medium text-[var(--label-secondary)]">
                      模式
                    </span>
                    <div className="inline-flex rounded-lg bg-[var(--bg-surface-secondary)] p-0.5">
                      {(['chat', 'agent'] as const).map((modeOption) => {
                        const active = sessionDetail.mode === modeOption
                        return (
                          <button
                            key={modeOption}
                            type="button"
                            disabled={mutating}
                            onClick={() => void handleChangeMode(modeOption)}
                            className={`apple-focus-ring rounded-md px-2.5 py-1 text-[0.75rem] font-medium transition-colors ${
                              active
                                ? 'bg-[var(--bg-surface)] text-[var(--label-primary)] shadow-sm'
                                : 'text-[var(--label-secondary)] hover:text-[var(--label-primary)]'
                            }`}
                          >
                            {modeOption === 'agent' ? 'Agent' : 'Chat'}
                          </button>
                        )
                      })}
                    </div>
                  </div>

                  <div className="flex min-w-0 flex-1 items-center justify-end gap-2">
                    <label
                      htmlFor="session-model-select"
                      className="shrink-0 text-[0.75rem] font-medium text-[var(--label-secondary)]"
                    >
                      会话模型
                    </label>
                    <select
                      id="session-model-select"
                      value={currentModelValue}
                      disabled={mutating}
                      onChange={(e) => void handleChangeModel(e.target.value)}
                      className="apple-input max-w-xs py-1 text-[0.75rem]"
                    >
                      <option value="">
                        {modelsConfig
                          ? `跟随全局默认 (${modelsConfig.default_provider} / ${modelsConfig.default_model})`
                          : '跟随全局默认'}
                      </option>
                      {hasFallbackModelOption &&
                        sessionDetail.provider &&
                        sessionDetail.model && (
                          <option value={currentModelValue}>
                            {sessionDetail.provider} / {sessionDetail.model}
                            （当前配置）
                          </option>
                        )}
                      {modelsConfig?.providers.map((provider) => (
                        <optgroup key={provider.name} label={provider.name}>
                          {provider.models.map((modelName) => (
                            <option
                              key={`${provider.name}::${modelName}`}
                              value={`${provider.name}::${modelName}`}
                            >
                              {modelName}
                            </option>
                          ))}
                        </optgroup>
                      ))}
                    </select>
                  </div>
                </div>

                {actionNotice && (
                  <div
                    className={`mt-2.5 rounded-lg px-3 py-1.5 text-[0.75rem] ${
                      actionNotice.kind === 'err'
                        ? 'bg-[var(--status-red-soft)] text-[var(--status-red)]'
                        : 'bg-[var(--status-green-soft)] text-[var(--status-green)]'
                    }`}
                  >
                    {actionNotice.text}
                  </div>
                )}
              </div>

              {/* Message history */}
              <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                <div className="mb-3 flex items-center justify-between gap-2 text-[0.75rem] text-[var(--label-secondary)]">
                  <span>
                    历史消息（共 {sessionDetail.message_count} 条）
                  </span>
                  <span className="font-mono text-[0.6875rem] text-[var(--label-tertiary)]">
                    生效模型: {sessionDetail.effective_provider} /{' '}
                    {sessionDetail.effective_model}
                  </span>
                </div>

                {sessionDetail.messages.length === 0 ? (
                  <div className="apple-inset flex flex-col items-center justify-center px-4 py-12 text-center">
                    <div className="mb-2 flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--bg-surface-secondary)] text-[var(--label-tertiary)]">
                      <MessageSquare className="h-4 w-4" />
                    </div>
                    <div className="text-[0.8125rem] text-[var(--label-tertiary)]">
                      当前会话暂无历史消息
                    </div>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {sessionDetail.messages.map((msg, idx) => (
                      <MessageItemCard key={idx} message={msg} index={idx} />
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  )
}
