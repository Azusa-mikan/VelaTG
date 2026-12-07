import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  Bot,
  Check,
  Eraser,
  Hash,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Trash2,
  User,
  Users,
  X,
} from 'lucide-react'

import {
  clearGroupSession,
  deleteGroupSession,
  fetchGroupChatSettings,
  fetchGroups,
  fetchGroupSessionDetail,
  fetchGroupSessions,
  fetchModelsConfig,
  updateGroupChatSettings,
  updateGroupSession,
} from '../api'
import type {
  GroupChatSettings,
  GroupItem,
  GroupSessionDetailResponse,
  GroupSessionSummary,
  ModelsConfigResponse,
  PersonaMode,
  PrivateSessionMessage,
  PrivateSessionMessagePart,
} from '../api'
import { CompactionSettingsCard } from './CompactionSettingsCard'

type LeftSelection = { kind: 'global' } | { kind: 'group'; groupId: number }
type ConfirmAction = 'clear' | 'delete' | null

function getInitialChar(title: string): string {
  const trimmed = title.trim()
  if (!trimmed) return 'G'
  return trimmed.slice(0, 1).toUpperCase()
}

function formatDateTime(value: string | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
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
        checked
          ? 'bg-[var(--status-green)]'
          : 'bg-[var(--bg-surface-secondary)]'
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

function MessagePartView({ part }: { part: PrivateSessionMessagePart }) {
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

function MessageItemCard({
  message,
  index,
}: {
  message: PrivateSessionMessage
  index: number
}) {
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
            <span>{isResponse ? '助手' : '群消息'}</span>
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
          {message.timestamp && <span>{formatDateTime(message.timestamp)}</span>}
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

export function GroupChatPanel() {
  const [groups, setGroups] = useState<GroupItem[]>([])
  const [groupsLoading, setGroupsLoading] = useState<boolean>(true)
  const [groupsRefreshing, setGroupsRefreshing] = useState<boolean>(false)
  const [groupsError, setGroupsError] = useState<string | null>(null)
  const [groupQuery, setGroupQuery] = useState<string>('')

  const [modelsConfig, setModelsConfig] =
    useState<ModelsConfigResponse | null>(null)
  const [groupSettings, setGroupSettings] =
    useState<GroupChatSettings | null>(null)
  const [settingsLoading, setSettingsLoading] = useState<boolean>(true)
  const [settingsSaving, setSettingsSaving] = useState<boolean>(false)
  const [settingsNotice, setSettingsNotice] = useState<{
    kind: 'ok' | 'err'
    text: string
  } | null>(null)
  const [triggerWordInput, setTriggerWordInput] = useState<string>('')
  const [maxDeltaDraft, setMaxDeltaDraft] = useState<number>(50)

  const [selection, setSelection] = useState<LeftSelection>({ kind: 'global' })

  const [sessions, setSessions] = useState<GroupSessionSummary[]>([])
  const [sessionsLoading, setSessionsLoading] = useState<boolean>(false)
  const [sessionsRefreshing, setSessionsRefreshing] = useState<boolean>(false)
  const [sessionsError, setSessionsError] = useState<string | null>(null)

  const [selectedSessionId, setSelectedSessionId] = useState<number | null>(
    null,
  )
  const [sessionDetail, setSessionDetail] =
    useState<GroupSessionDetailResponse | null>(null)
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

  const groupsAbortRef = useRef<AbortController | null>(null)
  const sessionsAbortRef = useRef<AbortController | null>(null)
  const detailAbortRef = useRef<AbortController | null>(null)

  const loadGroups = useCallback(async (isRefresh = false) => {
    groupsAbortRef.current?.abort()
    const controller = new AbortController()
    groupsAbortRef.current = controller

    if (isRefresh) {
      setGroupsRefreshing(true)
    }

    try {
      const data = await fetchGroups(controller.signal)
      setGroups(data.items)
      setGroupsError(null)
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return
      }
      const message =
        err instanceof Error ? err.message : '无法加载群组列表'
      setGroupsError(message)
    } finally {
      if (groupsAbortRef.current === controller) {
        setGroupsLoading(false)
        setGroupsRefreshing(false)
      }
    }
  }, [])

  useEffect(() => {
    const groupsController = new AbortController()
    const modelsController = new AbortController()
    const settingsController = new AbortController()
    groupsAbortRef.current = groupsController

    fetchGroups(groupsController.signal)
      .then((data) => {
        setGroups(data.items)
        setGroupsError(null)
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return
        }
        const message =
          err instanceof Error ? err.message : '无法加载群组列表'
        setGroupsError(message)
      })
      .finally(() => {
        if (groupsAbortRef.current === groupsController) {
          setGroupsLoading(false)
        }
      })

    fetchModelsConfig(modelsController.signal)
      .then((data) => setModelsConfig(data))
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return
        }
      })

    fetchGroupChatSettings(settingsController.signal)
      .then((data) => {
        setGroupSettings(data)
        setMaxDeltaDraft(data.max_delta_messages)
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return
        }
        const message =
          err instanceof Error ? err.message : '无法加载群聊全局设置'
        setSettingsNotice({ kind: 'err', text: message })
      })
      .finally(() => {
        setSettingsLoading(false)
      })

    return () => {
      groupsAbortRef.current?.abort()
      sessionsAbortRef.current?.abort()
      detailAbortRef.current?.abort()
      modelsController.abort()
      settingsController.abort()
    }
  }, [])

  const loadSessionDetail = useCallback(
    async (groupId: number, sessionId: number, isRefresh = false) => {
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
        const detail = await fetchGroupSessionDetail(
          groupId,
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
          err instanceof Error ? err.message : '无法加载群聊会话详情'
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

  const loadGroupSessions = useCallback(
    async (
      groupId: number,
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
        const data = await fetchGroupSessions(groupId, controller.signal)
        if (sessionsAbortRef.current !== controller) {
          return
        }
        setSessions(data.items)

        const preferredId = options?.preferredSessionId
        let nextTarget: GroupSessionSummary | undefined
        if (preferredId !== undefined && preferredId !== null) {
          nextTarget = data.items.find((item) => item.id === preferredId)
        }
        if (!nextTarget) {
          nextTarget =
            data.items.find((item) => item.topic_id === 0) ?? data.items[0]
        }

        if (nextTarget) {
          setSelectedSessionId(nextTarget.id)
          void loadSessionDetail(groupId, nextTarget.id)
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
          err instanceof Error ? err.message : '无法加载群聊话题/会话列表'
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

  const handleUpdateGroupSettings = useCallback(
    async (patch: Partial<GroupChatSettings>, savedText: string) => {
      if (!groupSettings || settingsSaving) return
      const nextPayload: GroupChatSettings = {
        ...groupSettings,
        ...patch,
      }
      setSettingsSaving(true)
      setSettingsNotice(null)
      try {
        const updated = await updateGroupChatSettings(nextPayload)
        setGroupSettings(updated)
        setMaxDeltaDraft(updated.max_delta_messages)
        setSettingsNotice({ kind: 'ok', text: savedText })
      } catch (err) {
        const message =
          err instanceof Error ? err.message : '保存群聊全局设置失败'
        setSettingsNotice({ kind: 'err', text: message })
      } finally {
        setSettingsSaving(false)
      }
    },
    [groupSettings, settingsSaving],
  )

  const handleAddTriggerWord = useCallback(() => {
    if (!groupSettings || settingsSaving) return
    const cleaned = triggerWordInput.trim()
    if (!cleaned) return
    if (groupSettings.trigger_words.includes(cleaned)) {
      setTriggerWordInput('')
      return
    }
    const nextWords = [...groupSettings.trigger_words, cleaned]
    setTriggerWordInput('')
    void handleUpdateGroupSettings(
      { trigger_words: nextWords },
      `已添加触发词「${cleaned}」`,
    )
  }, [groupSettings, handleUpdateGroupSettings, settingsSaving, triggerWordInput])

  const handleRemoveTriggerWord = useCallback(
    (word: string) => {
      if (!groupSettings || settingsSaving) return
      const nextWords = groupSettings.trigger_words.filter((w) => w !== word)
      void handleUpdateGroupSettings(
        { trigger_words: nextWords },
        `已移除触发词「${word}」`,
      )
    },
    [groupSettings, handleUpdateGroupSettings, settingsSaving],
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

  const handleSelectGroup = useCallback(
    (groupId: number) => {
      setSelection({ kind: 'group', groupId })
      setSessions([])
      setSelectedSessionId(null)
      setSessionDetail(null)
      setTitleDraft('')
      setConfirmAction(null)
      setActionNotice(null)
      void loadGroupSessions(groupId)
    },
    [loadGroupSessions],
  )

  const handleSelectSession = useCallback(
    (sessionId: number) => {
      if (selection.kind !== 'group') return
      setSelectedSessionId(sessionId)
      setConfirmAction(null)
      setActionNotice(null)
      void loadSessionDetail(selection.groupId, sessionId)
    },
    [loadSessionDetail, selection],
  )

  const syncSessionSummary = useCallback((summary: GroupSessionSummary) => {
    setSessions((prev) =>
      prev.map((item) => (item.id === summary.id ? summary : item)),
    )
    setSessionDetail((prev) =>
      prev && prev.id === summary.id ? { ...prev, ...summary } : prev,
    )
  }, [])

  const handleSaveTitle = useCallback(async () => {
    if (selection.kind !== 'group' || !sessionDetail || mutating) return
    const trimmed = titleDraft.trim()
    if (!trimmed || trimmed === sessionDetail.title) return

    setMutating(true)
    setActionNotice(null)
    try {
      const updated = await updateGroupSession(
        selection.groupId,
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
        selection.kind !== 'group' ||
        !sessionDetail ||
        sessionDetail.mode === mode ||
        mutating
      ) {
        return
      }
      setMutating(true)
      setActionNotice(null)
      try {
        const updated = await updateGroupSession(
          selection.groupId,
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
      if (selection.kind !== 'group' || !sessionDetail || mutating) return
      setMutating(true)
      setActionNotice(null)
      try {
        const parsed = parseSessionModelValue(rawValue)
        const updated = parsed
          ? await updateGroupSession(selection.groupId, sessionDetail.id, {
              provider: parsed.provider,
              model: parsed.model,
            })
          : await updateGroupSession(selection.groupId, sessionDetail.id, {
              reset_model: true,
            })
        syncSessionSummary(updated)
        setActionNotice({
          kind: 'ok',
          text: parsed
            ? `已设为 ${parsed.provider} / ${parsed.model}`
            : '已恢复跟随全局默认模型',
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : '更新模型失败'
        setActionNotice({ kind: 'err', text: message })
      } finally {
        setMutating(false)
      }
    },
    [mutating, selection, sessionDetail, syncSessionSummary],
  )

  const handleClearSession = useCallback(async () => {
    if (selection.kind !== 'group' || !sessionDetail || mutating) return
    if (confirmAction !== 'clear') {
      setConfirmAction('clear')
      return
    }
    setMutating(true)
    setActionNotice(null)
    try {
      const cleared = await clearGroupSession(
        selection.groupId,
        sessionDetail.id,
      )
      syncSessionSummary(cleared)
      setSessionDetail((prev) =>
        prev && prev.id === cleared.id
          ? { ...prev, ...cleared, messages: [] }
          : prev,
      )
      setConfirmAction(null)
      void loadGroups(true)
      setActionNotice({ kind: 'ok', text: '已清空群聊上下文并推进流游标' })
    } catch (err) {
      const message = err instanceof Error ? err.message : '清空上下文失败'
      setActionNotice({ kind: 'err', text: message })
    } finally {
      setMutating(false)
    }
  }, [confirmAction, loadGroups, mutating, selection, sessionDetail, syncSessionSummary])

  const handleDeleteSession = useCallback(async () => {
    if (selection.kind !== 'group' || !sessionDetail || mutating) return
    if (confirmAction !== 'delete') {
      setConfirmAction('delete')
      return
    }
    const targetGroupId = selection.groupId
    const targetSessionId = sessionDetail.id
    setMutating(true)
    setActionNotice(null)
    try {
      const result = await deleteGroupSession(targetGroupId, targetSessionId)
      setConfirmAction(null)
      await loadGroupSessions(targetGroupId, {
        preferredSessionId: result.next_session_id,
        isRefresh: true,
      })
      void loadGroups(true)
      setActionNotice({ kind: 'ok', text: `已删除会话 #${result.deleted_id}` })
    } catch (err) {
      const message = err instanceof Error ? err.message : '删除会话失败'
      setActionNotice({ kind: 'err', text: message })
    } finally {
      setMutating(false)
    }
  }, [confirmAction, loadGroupSessions, loadGroups, mutating, selection, sessionDetail])

  const filteredGroups = useMemo(() => {
    const q = groupQuery.trim().toLowerCase()
    if (!q) return groups
    return groups.filter((item) => {
      const matchTitle = item.title.toLowerCase().includes(q)
      const matchUsername = item.username?.toLowerCase().includes(q) ?? false
      const matchId = String(item.id).includes(q)
      return matchTitle || matchUsername || matchId
    })
  }, [groupQuery, groups])

  const selectedGroup = useMemo(() => {
    if (selection.kind !== 'group') return null
    return groups.find((item) => item.id === selection.groupId) ?? null
  }, [groups, selection])

  const showTopicsColumn =
    selection.kind === 'group' &&
    Boolean(selectedGroup?.is_forum || sessions.some((s) => s.topic_id > 0))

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

  const gridClass = showTopicsColumn
    ? 'lg:grid-cols-[16.5rem_17rem_minmax(0,1fr)]'
    : 'lg:grid-cols-[17.5rem_minmax(0,1fr)]'

  return (
    <section
      className={`apple-card grid min-h-[34rem] grid-cols-1 overflow-hidden lg:h-[calc(100vh-11.5rem)] ${gridClass}`}
    >
      {/* Column 1: Global Settings + Group list */}
      <div className="flex min-h-0 flex-col border-b border-[var(--separator)] lg:border-b-0 lg:border-r">
        <div className="flex items-center justify-between border-b border-[var(--separator)] px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="text-[0.875rem] font-semibold text-[var(--label-primary)]">
              群组列表
            </span>
            <span className="rounded-full bg-[var(--bg-surface-secondary)] px-2 py-0.5 font-mono text-[0.6875rem] tabular-nums text-[var(--label-secondary)]">
              {groups.length}
            </span>
          </div>

          <button
            type="button"
            onClick={() => void loadGroups(true)}
            disabled={groupsRefreshing}
            className="apple-btn-secondary apple-focus-ring h-7 px-2.5 text-[0.75rem]"
          >
            <RefreshCw
              className={`h-3 w-3 text-[var(--accent)] ${
                groupsRefreshing ? 'animate-spin' : ''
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
              value={groupQuery}
              onChange={(e) => setGroupQuery(e.target.value)}
              placeholder="搜索群组名称或 Chat ID"
              className="apple-input py-1.5 pl-8 pr-3 text-[0.8125rem]"
            />
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {/* Pinned Global Settings */}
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
                触发策略与上下文流配置
              </div>
            </div>
          </button>

          <div className="my-2 border-b border-[var(--separator)]" />

          {groupsError ? (
            <div className="apple-inset m-1 border-[var(--status-red)]/35 bg-[var(--status-red-soft)] p-3">
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-red)]" />
                <span className="break-words text-[0.75rem] text-[var(--status-red)]">
                  {groupsError}
                </span>
              </div>
              <button
                type="button"
                onClick={() => void loadGroups(true)}
                className="apple-btn-secondary apple-focus-ring mt-2.5 h-7 px-2.5 text-[0.75rem]"
              >
                重试
              </button>
            </div>
          ) : groupsLoading ? (
            <div className="px-3 py-6 text-[0.8125rem] text-[var(--label-tertiary)]">
              正在加载群组列表...
            </div>
          ) : filteredGroups.length === 0 ? (
            <div className="flex flex-col items-center justify-center px-3 py-10 text-center">
              <div className="mb-2.5 flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--bg-surface-secondary)] text-[var(--label-tertiary)]">
                <Users className="h-4 w-4" />
              </div>
              <div className="text-[0.8125rem] text-[var(--label-tertiary)]">
                {groupQuery.trim() ? '没有匹配的群组' : '暂无群组记录'}
              </div>
            </div>
          ) : (
            <div className="space-y-1">
              {filteredGroups.map((item) => {
                const isSelected =
                  selection.kind === 'group' && selection.groupId === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleSelectGroup(item.id)}
                    className={`apple-focus-ring flex w-full items-start gap-3 rounded-xl px-3 py-2.5 text-left transition-colors ${
                      isSelected
                        ? 'bg-[var(--accent-soft)] text-[var(--label-primary)]'
                        : 'hover:bg-[var(--bg-surface-hover)]'
                    }`}
                  >
                    <div
                      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[0.75rem] font-semibold ${
                        isSelected
                          ? 'bg-[var(--accent)] text-[var(--accent-contrast)]'
                          : 'bg-[var(--bg-surface-secondary)] text-[var(--label-primary)]'
                      }`}
                    >
                      {getInitialChar(item.title)}
                    </div>

                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-[0.8125rem] font-medium text-[var(--label-primary)]">
                          {item.title}
                        </span>
                        {item.is_forum && (
                          <span className="shrink-0 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--accent)]">
                            话题群
                          </span>
                        )}
                      </div>

                      <div className="flex items-center justify-between gap-2 font-mono text-[0.75rem] text-[var(--label-secondary)]">
                        <span className="truncate">
                          {item.username ? `@${item.username}` : `ID ${item.id}`}
                        </span>
                        {item.message_count > 0 && (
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

      {/* Column 2 (temporary for forum groups): Topic sessions list */}
      {showTopicsColumn && selection.kind === 'group' && (
        <div className="flex min-h-0 flex-col border-b border-[var(--separator)] lg:border-b-0 lg:border-r">
          <div className="flex items-center justify-between border-b border-[var(--separator)] px-4 py-3">
            <div className="flex items-center gap-2">
              <span className="text-[0.875rem] font-semibold text-[var(--label-primary)]">
                话题列表
              </span>
              <span className="rounded-full bg-[var(--bg-surface-secondary)] px-2 py-0.5 font-mono text-[0.6875rem] tabular-nums text-[var(--label-secondary)]">
                {sessions.length}
              </span>
            </div>

            <button
              type="button"
              onClick={() =>
                void loadGroupSessions(selection.groupId, {
                  preferredSessionId: selectedSessionId,
                  isRefresh: true,
                })
              }
              disabled={sessionsRefreshing}
              aria-label="刷新话题列表"
              className="apple-btn-secondary apple-focus-ring h-7 w-7 p-0"
            >
              <RefreshCw
                className={`h-3 w-3 text-[var(--accent)] ${
                  sessionsRefreshing ? 'animate-spin' : ''
                }`}
              />
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {sessionsError ? (
              <div className="apple-inset m-1 border-[var(--status-red)]/35 bg-[var(--status-red-soft)] p-3 text-[0.75rem] text-[var(--status-red)]">
                {sessionsError}
              </div>
            ) : sessionsLoading ? (
              <div className="px-3 py-6 text-[0.8125rem] text-[var(--label-tertiary)]">
                正在加载话题列表...
              </div>
            ) : sessions.length === 0 ? (
              <div className="flex flex-col items-center justify-center px-3 py-10 text-center">
                <div className="mb-2.5 flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--bg-surface-secondary)] text-[var(--label-tertiary)]">
                  <Hash className="h-4 w-4" />
                </div>
                <div className="text-[0.8125rem] text-[var(--label-tertiary)]">
                  该群暂未触发过话题对话
                </div>
              </div>
            ) : (
              <div className="space-y-1">
                {sessions.map((item) => {
                  const isSelected = selectedSessionId === item.id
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
                        <span
                          className={`shrink-0 rounded-md px-1.5 py-0.5 text-[0.6875rem] font-medium ${
                            item.mode === 'agent'
                              ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                              : 'bg-[var(--bg-surface-secondary)] text-[var(--label-secondary)]'
                          }`}
                        >
                          {item.mode === 'agent' ? 'Agent' : 'Chat'}
                        </span>
                      </div>
                      <div className="mt-1.5 flex items-center justify-between gap-2 font-mono text-[0.6875rem] text-[var(--label-tertiary)]">
                        <span>
                          {item.topic_id > 0 ? `Topic #${item.topic_id}` : '主话题'}
                        </span>
                        <span className="tabular-nums">
                          {item.message_count} 条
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
                群聊全局设置
              </h2>
              <p className="mt-1 text-[0.8125rem] text-[var(--label-secondary)]">
                管理群聊默认触发方式、触发词以及群聊上下文流（Flow）的增量注入上限。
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
                    新群会话默认模式
                  </div>
                  <div className="mt-0.5 text-[0.75rem] text-[var(--label-secondary)]">
                    首次在群聊触发对话时默认使用 Chat 或 Agent 模式
                  </div>
                </div>
                {groupSettings ? (
                  <div className="inline-flex rounded-lg bg-[var(--bg-surface-secondary)] p-0.5">
                    {(['chat', 'agent'] as const).map((modeOption) => {
                      const active = groupSettings.default_mode === modeOption
                      return (
                        <button
                          key={modeOption}
                          type="button"
                          disabled={settingsSaving}
                          onClick={() => {
                            if (active) return
                            void handleUpdateGroupSettings(
                              { default_mode: modeOption },
                              `新群会话默认模式已设为 ${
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
                    全消息响应
                  </div>
                  <div className="mt-0.5 text-[0.75rem] text-[var(--label-secondary)]">
                    关闭时仅在 @Bot、回复 Bot 或命中触发词时回复；开启后响应所有群消息
                  </div>
                </div>
                {groupSettings ? (
                  <AppleSwitch
                    checked={groupSettings.respond_all}
                    disabled={settingsSaving}
                    label="切换群聊全消息响应"
                    onChange={(nextChecked) =>
                      void handleUpdateGroupSettings(
                        { respond_all: nextChecked },
                        nextChecked ? '已开启群聊全消息响应' : '已切换为按需触发响应',
                      )
                    }
                  />
                ) : (
                  <span className="text-[0.75rem] text-[var(--label-tertiary)]">
                    {settingsLoading ? '加载中...' : '未加载'}
                  </span>
                )}
              </div>

              <div className="space-y-2.5 px-4 py-3.5">
                <div>
                  <div className="text-[0.8125rem] font-medium text-[var(--label-primary)]">
                    特定触发词
                  </div>
                  <div className="mt-0.5 text-[0.75rem] text-[var(--label-secondary)]">
                    除 @Bot 和引用回复外，群消息包含任意触发词也会触发响应（不区分大小写）
                  </div>
                </div>

                {groupSettings && (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        value={triggerWordInput}
                        onChange={(e) => setTriggerWordInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            handleAddTriggerWord()
                          }
                        }}
                        placeholder="输入触发词后回车添加，例如 小猫"
                        className="apple-input min-w-0 flex-1 bg-[var(--bg-surface)] px-3 py-1.5 text-[0.8125rem]"
                      />
                      <button
                        type="button"
                        onClick={handleAddTriggerWord}
                        disabled={!triggerWordInput.trim() || settingsSaving}
                        className="apple-btn-secondary apple-focus-ring h-8 px-3 text-[0.75rem]"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        <span>添加</span>
                      </button>
                    </div>

                    {groupSettings.trigger_words.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {groupSettings.trigger_words.map((word) => (
                          <span
                            key={word}
                            className="inline-flex items-center gap-1 rounded-full border border-[var(--separator)] bg-[var(--bg-surface)] px-2.5 py-0.5 text-[0.75rem] text-[var(--label-primary)]"
                          >
                            <span>{word}</span>
                            <button
                              type="button"
                              disabled={settingsSaving}
                              onClick={() => handleRemoveTriggerWord(word)}
                              aria-label={`移除触发词 ${word}`}
                              className="rounded-full p-0.5 text-[var(--label-tertiary)] hover:text-[var(--status-red)]"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </span>
                        ))}
                      </div>
                    ) : (
                      <div className="text-[0.75rem] text-[var(--label-tertiary)]">
                        当前未设置触发词（仅响应 @Bot 与引用回复）
                      </div>
                    )}
                  </>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                <div>
                  <div className="text-[0.8125rem] font-medium text-[var(--label-primary)]">
                    单轮增量注入条数上限
                  </div>
                  <div className="mt-0.5 text-[0.75rem] text-[var(--label-secondary)]">
                    触发响应时最多补入多少条未读群聊记录（0 表示不限制）
                  </div>
                </div>
                {groupSettings && (
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min={0}
                      max={500}
                      value={maxDeltaDraft}
                      onChange={(e) => {
                        const val = Number(e.target.value)
                        setMaxDeltaDraft(Number.isFinite(val) ? val : 50)
                      }}
                      className="apple-input w-24 bg-[var(--bg-surface)] px-2.5 py-1 font-mono text-[0.8125rem]"
                    />
                    <button
                      type="button"
                      disabled={
                        settingsSaving ||
                        maxDeltaDraft === groupSettings.max_delta_messages
                      }
                      onClick={() =>
                        void handleUpdateGroupSettings(
                          {
                            max_delta_messages: Math.min(
                              500,
                              Math.max(0, Math.round(maxDeltaDraft || 0)),
                            ),
                          },
                          '已更新单轮增量注入上限',
                        )
                      }
                      className="apple-btn-secondary apple-focus-ring h-8 px-3 text-[0.75rem]"
                    >
                      保存
                    </button>
                  </div>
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
              </div>
            </div>
          ) : sessionsLoading || detailLoading ? (
            <div className="flex flex-1 items-center justify-center p-6 text-[0.8125rem] text-[var(--label-tertiary)]">
              正在加载群聊会话详情...
            </div>
          ) : !sessionDetail ? (
            <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
              <div className="mb-2.5 flex h-10 w-10 items-center justify-center rounded-2xl bg-[var(--bg-surface-secondary)] text-[var(--label-tertiary)]">
                <MessageSquare className="h-5 w-5" />
              </div>
              <div className="text-[0.8125rem] font-medium text-[var(--label-primary)]">
                {selectedGroup?.title ?? `群聊 ${selection.groupId}`}
              </div>
              <div className="mt-1 text-[0.75rem] text-[var(--label-tertiary)]">
                该群组暂未触发过对话上下文（可先在群内 @Bot 或配置白名单后触发）
              </div>
            </div>
          ) : (
            <>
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
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {confirmAction === 'clear' ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => void handleClearSession()}
                          disabled={mutating}
                          className="apple-focus-ring inline-flex h-7 items-center rounded-lg bg-[var(--status-red)] px-2.5 text-[0.75rem] font-medium text-[var(--accent-contrast)]"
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
                          className="apple-focus-ring inline-flex h-7 items-center rounded-lg bg-[var(--status-red)] px-2.5 text-[0.75rem] font-medium text-[var(--accent-contrast)]"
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
                          selection.groupId,
                          sessionDetail.id,
                          true,
                        )
                      }
                      disabled={detailRefreshing}
                      aria-label="刷新群聊会话详情"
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
                      htmlFor="group-session-model-select"
                      className="shrink-0 text-[0.75rem] font-medium text-[var(--label-secondary)]"
                    >
                      会话模型
                    </label>
                    <select
                      id="group-session-model-select"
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

              <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-[0.75rem] text-[var(--label-secondary)]">
                  <span>
                    历史消息（共 {sessionDetail.message_count} 条 · 流游标 #
                    {sessionDetail.flow_cursor}）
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
