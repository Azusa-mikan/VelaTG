import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  ArrowRightLeft,
  Check,
  Copy,
  MessageSquare,
  Plus,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
  UserCog,
} from 'lucide-react'

import { fetchPersonas, fetchToolsConfig, updateAllPersonas } from '../api'
import type {
  PersonaGroup,
  PersonaItem,
  PersonaMode,
  PersonasResponse,
  ToolCatalogItem,
} from '../api'

interface PersonasPanelProps {
  mode: PersonaMode
}

function cloneTools(tools: string[] | null | undefined): string[] | null {
  return Array.isArray(tools) ? [...tools] : null
}

function toolsEqual(
  a: string[] | null | undefined,
  b: string[] | null | undefined,
): boolean {
  const left = Array.isArray(a) ? a : null
  const right = Array.isArray(b) ? b : null
  if (left === null || right === null) {
    return left === right
  }
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function cloneGroup(group: PersonaGroup): PersonaGroup {
  return {
    active_id: group.active_id,
    items: group.items.map((item) => ({
      ...item,
      tools: cloneTools(item.tools),
    })),
  }
}

function groupsEqual(a: PersonaGroup, b: PersonaGroup): boolean {
  if (a.active_id !== b.active_id) return false
  if (a.items.length !== b.items.length) return false
  for (let i = 0; i < a.items.length; i += 1) {
    const left = a.items[i]
    const right = b.items[i]
    if (
      left.id !== right.id ||
      left.name !== right.name ||
      left.description !== right.description ||
      left.prompt !== right.prompt ||
      !toolsEqual(left.tools, right.tools)
    ) {
      return false
    }
  }
  return true
}

function generatePersonaId(existing: PersonaItem[]): string {
  const used = new Set(existing.map((item) => item.id))
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    const candidate = `p-${crypto.randomUUID().slice(0, 8)}`
    if (!used.has(candidate)) return candidate
  }
  let index = 1
  while (used.has(`persona-${index}`)) {
    index += 1
  }
  return `persona-${index}`
}

function buildUniquePersonaName(baseName: string, existing: PersonaItem[]): string {
  const used = new Set(existing.map((item) => item.name.trim()))
  if (!used.has(baseName)) return baseName
  let index = 1
  while (used.has(`${baseName} ${index}`)) {
    index += 1
  }
  return `${baseName} ${index}`
}

function getPreferredSelection(group: PersonaGroup): string | null {
  if (
    group.active_id &&
    group.items.some((item) => item.id === group.active_id)
  ) {
    return group.active_id
  }
  return group.items[0]?.id ?? null
}

const EMPTY_RESPONSE: PersonasResponse = {
  agent: { active_id: null, items: [] },
  chat: { active_id: null, items: [] },
}

export function PersonasPanel({ mode }: PersonasPanelProps) {
  const [serverData, setServerData] = useState<PersonasResponse>(EMPTY_RESPONSE)
  const [draftData, setDraftData] = useState<PersonasResponse>(EMPTY_RESPONSE)
  const [selectedIds, setSelectedIds] = useState<Record<PersonaMode, string | null>>({
    agent: null,
    chat: null,
  })
  const [toolCatalog, setToolCatalog] = useState<ToolCatalogItem[]>([])
  const [loading, setLoading] = useState<boolean>(true)
  const [saving, setSaving] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const noticeTimerRef = useRef<number | null>(null)

  const showNotice = useCallback((text: string) => {
    setNotice(text)
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current)
    }
    noticeTimerRef.current = window.setTimeout(() => {
      setNotice(null)
    }, 3200)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const toolsController = new AbortController()

    fetchPersonas(controller.signal)
      .then((data) => {
        const cloned: PersonasResponse = {
          agent: cloneGroup(data.agent),
          chat: cloneGroup(data.chat),
        }
        setServerData(cloned)
        setDraftData({
          agent: cloneGroup(data.agent),
          chat: cloneGroup(data.chat),
        })
        setSelectedIds({
          agent: getPreferredSelection(data.agent),
          chat: getPreferredSelection(data.chat),
        })
        setError(null)
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return
        }
        const message =
          err instanceof Error ? err.message : '无法加载人设配置'
        setError(message)
      })
      .finally(() => {
        setLoading(false)
      })

    fetchToolsConfig(toolsController.signal)
      .then((data) => {
        setToolCatalog(data.catalog)
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return
        }
      })

    return () => {
      controller.abort()
      toolsController.abort()
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current)
      }
    }
  }, [])

  const currentDraft = draftData[mode]
  const selectedId = selectedIds[mode]

  const isDirty = useMemo(
    () =>
      !groupsEqual(draftData.agent, serverData.agent) ||
      !groupsEqual(draftData.chat, serverData.chat),
    [draftData, serverData],
  )

  const selectedPersona = useMemo(
    () =>
      currentDraft.items.find((item) => item.id === selectedId) ??
      currentDraft.items[0] ??
      null,
    [currentDraft, selectedId],
  )

  const activePersona = useMemo(
    () =>
      currentDraft.active_id
        ? (currentDraft.items.find((item) => item.id === currentDraft.active_id) ??
          null)
        : null,
    [currentDraft],
  )

  const updateCurrentGroup = useCallback(
    (updater: (prev: PersonaGroup) => PersonaGroup) => {
      setDraftData((prev) => ({
        ...prev,
        [mode]: updater(prev[mode]),
      }))
      setError(null)
    },
    [mode],
  )

  const handleSelectPersona = useCallback(
    (id: string) => {
      setSelectedIds((prev) => ({ ...prev, [mode]: id }))
      setError(null)
    },
    [mode],
  )

  const handleCreatePersona = useCallback(() => {
    const newId = generatePersonaId(currentDraft.items)
    const defaultName = buildUniquePersonaName(
      mode === 'agent' ? '新 Agent 人设' : '新 Chat 人设',
      currentDraft.items,
    )
    const newItem: PersonaItem = {
      id: newId,
      name: defaultName,
      description: '',
      prompt: '',
      tools: null,
    }

    updateCurrentGroup((prev) => ({
      ...prev,
      items: [...prev.items, newItem],
    }))
    setSelectedIds((prev) => ({ ...prev, [mode]: newId }))
  }, [currentDraft, mode, updateCurrentGroup])

  const handleDuplicatePersona = useCallback(() => {
    if (!selectedPersona) return
    const newId = generatePersonaId(currentDraft.items)
    const copyName = buildUniquePersonaName(
      `${selectedPersona.name} 副本`,
      currentDraft.items,
    ).slice(0, 80)

    const copyItem: PersonaItem = {
      id: newId,
      name: copyName,
      description: selectedPersona.description,
      prompt: selectedPersona.prompt,
      tools: cloneTools(selectedPersona.tools),
    }

    updateCurrentGroup((prev) => ({
      ...prev,
      items: [...prev.items, copyItem],
    }))
    setSelectedIds((prev) => ({ ...prev, [mode]: newId }))
  }, [currentDraft, mode, selectedPersona, updateCurrentGroup])

  const handleDeletePersona = useCallback(() => {
    if (!selectedPersona) return
    const targetId = selectedPersona.id
    const currentIndex = currentDraft.items.findIndex(
      (item) => item.id === targetId,
    )
    const remaining = currentDraft.items.filter((item) => item.id !== targetId)
    const nextFallback =
      remaining[Math.min(currentIndex, Math.max(0, remaining.length - 1))]?.id ??
      null

    updateCurrentGroup((prev) => ({
      active_id: prev.active_id === targetId ? null : prev.active_id,
      items: prev.items.filter((item) => item.id !== targetId),
    }))
    setSelectedIds((prev) => ({ ...prev, [mode]: nextFallback }))
  }, [currentDraft, mode, selectedPersona, updateCurrentGroup])

  const handleToggleActive = useCallback(
    (targetId: string) => {
      updateCurrentGroup((prev) => ({
        ...prev,
        active_id: prev.active_id === targetId ? null : targetId,
      }))
    },
    [updateCurrentGroup],
  )

  const handleDeactivateAll = useCallback(() => {
    updateCurrentGroup((prev) => ({
      ...prev,
      active_id: null,
    }))
  }, [updateCurrentGroup])

  const handleUpdateField = useCallback(
    (field: 'name' | 'description' | 'prompt', value: string) => {
      if (!selectedPersona) return
      const targetId = selectedPersona.id
      updateCurrentGroup((prev) => ({
        ...prev,
        items: prev.items.map((item) =>
          item.id === targetId ? { ...item, [field]: value } : item,
        ),
      }))
    },
    [selectedPersona, updateCurrentGroup],
  )

  const handleMoveToOtherMode = useCallback(() => {
    if (!selectedPersona) return
    const targetMode: PersonaMode = mode === 'agent' ? 'chat' : 'agent'
    const sourceItems = draftData[mode].items
    const targetGroup = draftData[targetMode]
    const currentIndex = sourceItems.findIndex(
      (item) => item.id === selectedPersona.id,
    )
    const remaining = sourceItems.filter(
      (item) => item.id !== selectedPersona.id,
    )
    const nextFallback =
      remaining[Math.min(currentIndex, Math.max(0, remaining.length - 1))]?.id ??
      null

    const idConflict = targetGroup.items.some(
      (item) => item.id === selectedPersona.id,
    )
    const movedId = idConflict
      ? generatePersonaId(targetGroup.items)
      : selectedPersona.id
    const movedItem: PersonaItem = {
      ...selectedPersona,
      id: movedId,
      tools: cloneTools(selectedPersona.tools),
    }

    setDraftData((prev) => ({
      ...prev,
      [mode]: {
        active_id:
          prev[mode].active_id === selectedPersona.id
            ? null
            : prev[mode].active_id,
        items: prev[mode].items.filter(
          (item) => item.id !== selectedPersona.id,
        ),
      },
      [targetMode]: {
        ...prev[targetMode],
        items: [...prev[targetMode].items, movedItem],
      },
    }))
    setSelectedIds((prev) => ({
      ...prev,
      [mode]: nextFallback,
      [targetMode]: movedId,
    }))
    setError(null)
    showNotice(
      targetMode === 'chat'
        ? '已移到 Chat，点击保存配置生效'
        : '已移到 Agent，点击保存配置生效',
    )
  }, [draftData, mode, selectedPersona, showNotice])

  const handleSetToolsFollowDefault = useCallback(() => {
    if (!selectedPersona) return
    updateCurrentGroup((prev) => ({
      ...prev,
      items: prev.items.map((item) =>
        item.id === selectedPersona.id ? { ...item, tools: null } : item,
      ),
    }))
  }, [selectedPersona, updateCurrentGroup])

  const handleEnableCustomTools = useCallback(() => {
    if (!selectedPersona) return
    const defaultIds =
      mode === 'agent'
        ? toolCatalog.filter((item) => item.enabled).map((item) => item.id)
        : []
    updateCurrentGroup((prev) => ({
      ...prev,
      items: prev.items.map((item) =>
        item.id === selectedPersona.id
          ? {
              ...item,
              tools: Array.isArray(item.tools) ? [...item.tools] : defaultIds,
            }
          : item,
      ),
    }))
  }, [mode, selectedPersona, toolCatalog, updateCurrentGroup])

  const handleToggleTool = useCallback(
    (toolId: string) => {
      if (!selectedPersona) return
      updateCurrentGroup((prev) => ({
        ...prev,
        items: prev.items.map((item) => {
          if (item.id !== selectedPersona.id) return item
          const baseList = Array.isArray(item.tools)
            ? [...item.tools]
            : mode === 'agent'
              ? toolCatalog.filter((t) => t.enabled).map((t) => t.id)
              : []
          const exists = baseList.includes(toolId)
          const nextList = exists
            ? baseList.filter((id) => id !== toolId)
            : [...baseList, toolId]
          return { ...item, tools: nextList }
        }),
      }))
    },
    [mode, selectedPersona, toolCatalog, updateCurrentGroup],
  )

  const handleReset = useCallback(() => {
    const restored: PersonasResponse = {
      agent: cloneGroup(serverData.agent),
      chat: cloneGroup(serverData.chat),
    }
    setDraftData(restored)
    setSelectedIds((prev) => ({
      agent:
        prev.agent &&
        restored.agent.items.some((item) => item.id === prev.agent)
          ? prev.agent
          : getPreferredSelection(restored.agent),
      chat:
        prev.chat && restored.chat.items.some((item) => item.id === prev.chat)
          ? prev.chat
          : getPreferredSelection(restored.chat),
    }))
    setError(null)
    showNotice('已恢复为当前已保存的配置')
  }, [serverData, showNotice])

  const handleSave = useCallback(async () => {
    setError(null)

    const normalizeGroup = (
      groupMode: PersonaMode,
      group: PersonaGroup,
    ): PersonaGroup | null => {
      const normalizedItems: PersonaItem[] = []
      for (const item of group.items) {
        const cleanedName = item.name.trim()
        if (!cleanedName) {
          setSelectedIds((prev) => ({ ...prev, [groupMode]: item.id }))
          setError(
            `${groupMode === 'agent' ? 'Agent' : 'Chat'} 分组存在名称为空的人设预设，请先填写名称`,
          )
          return null
        }
        if (cleanedName.length > 80) {
          setSelectedIds((prev) => ({ ...prev, [groupMode]: item.id }))
          setError(
            `人设「${cleanedName.slice(0, 20)}...」名称不能超过 80 个字符`,
          )
          return null
        }
        normalizedItems.push({
          id: item.id.trim(),
          name: cleanedName,
          description: item.description.trim(),
          prompt: item.prompt,
          tools: cloneTools(item.tools),
        })
      }
      return {
        active_id: group.active_id,
        items: normalizedItems,
      }
    }

    const agentPayload = normalizeGroup('agent', draftData.agent)
    if (!agentPayload) return
    const chatPayload = normalizeGroup('chat', draftData.chat)
    if (!chatPayload) return

    setSaving(true)
    try {
      const updated = await updateAllPersonas({
        agent: agentPayload,
        chat: chatPayload,
      })
      setServerData({
        agent: cloneGroup(updated.agent),
        chat: cloneGroup(updated.chat),
      })
      setDraftData({
        agent: cloneGroup(updated.agent),
        chat: cloneGroup(updated.chat),
      })
      setSelectedIds((prev) => ({
        agent:
          prev.agent &&
          updated.agent.items.some((item) => item.id === prev.agent)
            ? prev.agent
            : getPreferredSelection(updated.agent),
        chat:
          prev.chat && updated.chat.items.some((item) => item.id === prev.chat)
            ? prev.chat
            : getPreferredSelection(updated.chat),
      }))
      showNotice('人设配置已保存')
    } catch (err) {
      const message =
        err instanceof Error ? err.message : '保存人设配置失败'
      setError(message)
    } finally {
      setSaving(false)
    }
  }, [draftData, showNotice])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        if (!loading && !saving && isDirty) {
          void handleSave()
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [handleSave, isDirty, loading, saving])

  const modeTitle = mode === 'agent' ? 'Agent 人设预设' : 'Chat 人设预设'
  const modeHint =
    mode === 'agent'
      ? '用于自主 Agent 任务与工具执行场景的系统人设预设。'
      : '用于 Telegram 日常对话场景的系统人设预设，保存后立即注入新回复。'

  const promptLineCount = selectedPersona
    ? selectedPersona.prompt === ''
      ? 0
      : selectedPersona.prompt.split('\n').length
    : 0
  const promptCharCount = selectedPersona ? selectedPersona.prompt.length : 0
  const isSelectedActive = Boolean(
    selectedPersona && currentDraft.active_id === selectedPersona.id,
  )

  return (
    <section className="apple-card grid min-h-[36rem] grid-cols-1 overflow-hidden lg:h-[calc(100vh-11.5rem)] lg:grid-cols-[19rem_minmax(0,1fr)]">
      {/* Left column: Preset list */}
      <div className="flex min-h-0 flex-col border-b border-[var(--separator)] lg:border-b-0 lg:border-r">
        <div className="flex items-center justify-between border-b border-[var(--separator)] px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="text-[0.875rem] font-semibold text-[var(--label-primary)]">
              预设列表
            </span>
            <span className="rounded-full bg-[var(--bg-surface-secondary)] px-2 py-0.5 font-mono text-[0.6875rem] tabular-nums text-[var(--label-secondary)]">
              {currentDraft.items.length}
            </span>
          </div>

          <button
            type="button"
            onClick={handleCreatePersona}
            disabled={loading || saving}
            className="apple-btn-secondary apple-focus-ring h-7 px-2.5 text-[0.75rem]"
          >
            <Plus className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span>新建</span>
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {loading ? (
            <div className="px-3 py-6 text-[0.8125rem] text-[var(--label-tertiary)]">
              正在加载人设列表...
            </div>
          ) : currentDraft.items.length === 0 ? (
            <div className="flex flex-col items-center justify-center px-4 py-10 text-center">
              <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-[var(--bg-surface-secondary)] text-[var(--label-tertiary)]">
                {mode === 'agent' ? (
                  <UserCog className="h-4 w-4" />
                ) : (
                  <MessageSquare className="h-4 w-4" />
                )}
              </div>
              <p className="mt-3 text-[0.8125rem] font-semibold text-[var(--label-primary)]">
                暂无人设预设
              </p>
              <p className="mt-1 text-[0.75rem] text-[var(--label-tertiary)]">
                创建一份系统提示词预设以定制回复风格
              </p>
              <button
                type="button"
                onClick={handleCreatePersona}
                className="apple-btn-secondary apple-focus-ring mt-4 h-8 px-3 text-[0.75rem]"
              >
                <Plus className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span>新建第一个预设</span>
              </button>
            </div>
          ) : (
            <div className="space-y-1">
              {currentDraft.items.map((item) => {
                const isSelected = selectedPersona?.id === item.id
                const isActive = currentDraft.active_id === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleSelectPersona(item.id)}
                    className={`apple-focus-ring flex w-full items-start gap-2.5 rounded-xl px-3 py-2.5 text-left transition-colors ${
                      isSelected
                        ? 'bg-[var(--accent-soft)]'
                        : 'hover:bg-[var(--bg-surface-hover)]'
                    }`}
                  >
                    <div
                      className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${
                        isSelected
                          ? 'bg-[var(--accent)] text-[var(--accent-contrast)]'
                          : 'bg-[var(--bg-surface-secondary)] text-[var(--label-tertiary)]'
                      }`}
                    >
                      {mode === 'agent' ? (
                        <UserCog className="h-3.5 w-3.5" />
                      ) : (
                        <MessageSquare className="h-3.5 w-3.5" />
                      )}
                    </div>

                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-[0.8125rem] font-semibold text-[var(--label-primary)]">
                          {item.name.trim() || '未命名预设'}
                        </span>
                        {isActive && (
                          <span className="shrink-0 rounded-full bg-[var(--status-green-soft)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--status-green)]">
                            生效中
                          </span>
                        )}
                      </div>

                      <div className="flex items-center justify-between gap-2 text-[0.75rem] text-[var(--label-tertiary)]">
                        <span className="truncate">
                          {item.description.trim() || '暂无简介'}
                        </span>
                        <span className="shrink-0 font-mono tabular-nums text-[var(--label-secondary)]">
                          {item.prompt.length} 字
                        </span>
                      </div>
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      </div>

      {/* Right column: Header bar + editor */}
      <div className="flex min-h-0 flex-col bg-[var(--bg-inset)]">
        {/* Top bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--separator)] bg-[var(--bg-surface)] px-5 py-3">
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[0.875rem] font-semibold text-[var(--label-primary)]">
                {modeTitle}
              </span>
              {activePersona ? (
                <span className="rounded-full bg-[var(--status-green-soft)] px-2.5 py-0.5 text-[0.75rem] font-medium text-[var(--status-green)]">
                  当前生效：{activePersona.name.trim() || '未命名预设'}
                </span>
              ) : (
                <span className="rounded-full bg-[var(--bg-surface-secondary)] px-2.5 py-0.5 text-[0.75rem] text-[var(--label-secondary)]">
                  未启用预设
                </span>
              )}
              {isDirty && (
                <span className="rounded-full bg-[var(--status-orange-soft)] px-2.5 py-0.5 text-[0.75rem] font-medium text-[var(--status-orange)]">
                  未保存
                </span>
              )}
            </div>
            <p className="truncate text-[0.75rem] text-[var(--label-tertiary)]">
              {modeHint}
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {currentDraft.active_id && (
              <button
                type="button"
                onClick={handleDeactivateAll}
                disabled={loading || saving}
                className="apple-btn-secondary apple-focus-ring h-8 px-2.5 text-[0.75rem]"
              >
                停用当前
              </button>
            )}

            <button
              type="button"
              onClick={handleReset}
              disabled={!isDirty || loading || saving}
              className="apple-btn-secondary apple-focus-ring h-8 px-2.5 text-[0.75rem]"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>重置</span>
            </button>

            <button
              type="button"
              onClick={() => void handleSave()}
              disabled={!isDirty || loading || saving}
              className="apple-btn-primary apple-focus-ring h-8 px-3.5 text-[0.75rem]"
            >
              <Save className="h-3.5 w-3.5" />
              <span>{saving ? '保存中...' : '保存配置'}</span>
            </button>
          </div>
        </div>

        {/* Status banners */}
        {(error || notice) && (
          <div className="border-b border-[var(--separator)] bg-[var(--bg-surface)] px-5 py-2.5">
            {error ? (
              <div className="flex items-center gap-2 text-[0.8125rem] font-medium text-[var(--status-red)]">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>{error}</span>
              </div>
            ) : (
              notice && (
                <div className="flex items-center gap-2 text-[0.8125rem] font-medium text-[var(--status-green)]">
                  <Check className="h-4 w-4 shrink-0" />
                  <span>{notice}</span>
                </div>
              )
            )}
          </div>
        )}

        {/* Editor body */}
        {loading ? (
          <div className="flex flex-1 items-center justify-center text-[0.8125rem] text-[var(--label-tertiary)]">
            正在加载人设配置...
          </div>
        ) : !selectedPersona ? (
          <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-[var(--bg-surface-secondary)] text-[var(--label-tertiary)]">
              <Sparkles className="h-5 w-5" />
            </div>
            <p className="mt-3 text-[0.875rem] font-semibold text-[var(--label-primary)]">
              当前没有选中的人设预设
            </p>
            <p className="mt-1 text-[0.75rem] text-[var(--label-tertiary)]">
              在左侧选择已有预设或新建一条提示词预设
            </p>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-5">
            {/* Selected preset toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--separator)] pb-4">
              <div className="flex min-w-0 items-center gap-2">
                <span className="rounded-full bg-[var(--bg-surface)] px-2.5 py-0.5 font-mono text-[0.75rem] text-[var(--label-secondary)] shadow-xs">
                  ID: {selectedPersona.id}
                </span>
                {isSelectedActive && (
                  <span className="rounded-full bg-[var(--status-green-soft)] px-2.5 py-0.5 text-[0.75rem] font-medium text-[var(--status-green)]">
                    已启用
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleToggleActive(selectedPersona.id)}
                  className={`apple-focus-ring inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[0.75rem] font-medium transition-colors ${
                    isSelectedActive
                      ? 'bg-[var(--status-green-soft)] text-[var(--status-green)]'
                      : 'border border-[var(--separator)] bg-[var(--bg-surface)] text-[var(--label-primary)] hover:border-[var(--accent)]'
                  }`}
                >
                  <Check className="h-3.5 w-3.5" />
                  <span>{isSelectedActive ? '取消生效' : '设为生效'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleDuplicatePersona}
                  className="apple-btn-secondary apple-focus-ring h-8 px-2.5 text-[0.75rem]"
                >
                  <Copy className="h-3.5 w-3.5" />
                  <span>复制</span>
                </button>

                <button
                  type="button"
                  onClick={handleMoveToOtherMode}
                  className="apple-btn-secondary apple-focus-ring h-8 px-2.5 text-[0.75rem]"
                >
                  <ArrowRightLeft className="h-3.5 w-3.5 text-[var(--accent)]" />
                  <span>{mode === 'agent' ? '移到 Chat' : '移到 Agent'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleDeletePersona}
                  className="apple-btn-destructive apple-focus-ring h-8 px-2.5 text-[0.75rem]"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>删除</span>
                </button>
              </div>
            </div>

            {/* Form fields */}
            <div className="mt-4 flex min-h-0 flex-1 flex-col gap-4">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <label className="block space-y-1.5">
                  <span className="flex items-center justify-between text-[0.8125rem] font-medium text-[var(--label-secondary)]">
                    <span>名称</span>
                    <span className="font-mono text-[0.75rem] tabular-nums text-[var(--label-tertiary)]">
                      {selectedPersona.name.trim().length}/80
                    </span>
                  </span>
                  <input
                    type="text"
                    value={selectedPersona.name}
                    maxLength={80}
                    onChange={(e) => handleUpdateField('name', e.target.value)}
                    placeholder="例如：温柔伴生助手"
                    className="apple-input bg-[var(--bg-surface)] px-3 py-2 text-[0.8125rem]"
                  />
                </label>

                <label className="block space-y-1.5">
                  <span className="block text-[0.8125rem] font-medium text-[var(--label-secondary)]">
                    简介（选填）
                  </span>
                  <input
                    type="text"
                    value={selectedPersona.description}
                    onChange={(e) =>
                      handleUpdateField('description', e.target.value)
                    }
                    placeholder="简要说明适用场景或性格特点"
                    className="apple-input bg-[var(--bg-surface)] px-3 py-2 text-[0.8125rem]"
                  />
                </label>
              </div>

              {/* Per-persona tool selection */}
              <div className="apple-inset space-y-2.5 bg-[var(--bg-surface)] px-3.5 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-[0.8125rem] font-medium text-[var(--label-secondary)]">
                      可用工具
                    </span>
                    <span className="text-[0.75rem] text-[var(--label-tertiary)]">
                      {Array.isArray(selectedPersona.tools)
                        ? `已自定义（${selectedPersona.tools.length} 项）`
                        : mode === 'agent'
                          ? '跟随默认：挂载全部已启用工具'
                          : '跟随默认：不挂载工具'}
                    </span>
                  </div>

                  <div className="inline-flex rounded-lg bg-[var(--bg-surface-secondary)] p-0.5">
                    <button
                      type="button"
                      onClick={handleSetToolsFollowDefault}
                      className={`apple-focus-ring rounded-md px-2.5 py-1 text-[0.75rem] font-medium transition-colors ${
                        !Array.isArray(selectedPersona.tools)
                          ? 'bg-[var(--bg-surface)] text-[var(--label-primary)] shadow-sm'
                          : 'text-[var(--label-secondary)] hover:text-[var(--label-primary)]'
                      }`}
                    >
                      跟随模式默认
                    </button>
                    <button
                      type="button"
                      onClick={handleEnableCustomTools}
                      className={`apple-focus-ring rounded-md px-2.5 py-1 text-[0.75rem] font-medium transition-colors ${
                        Array.isArray(selectedPersona.tools)
                          ? 'bg-[var(--bg-surface)] text-[var(--label-primary)] shadow-sm'
                          : 'text-[var(--label-secondary)] hover:text-[var(--label-primary)]'
                      }`}
                    >
                      自定义选择
                    </button>
                  </div>
                </div>

                {toolCatalog.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {toolCatalog.map((tool) => {
                      const customList = Array.isArray(selectedPersona.tools)
                        ? selectedPersona.tools
                        : null
                      const isChecked =
                        customList !== null
                          ? customList.includes(tool.id)
                          : mode === 'agent' && tool.enabled
                      return (
                        <button
                          key={tool.id}
                          type="button"
                          onClick={() => handleToggleTool(tool.id)}
                          className={`apple-focus-ring inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[0.75rem] transition-colors ${
                            isChecked
                              ? 'border-[var(--accent)]/45 bg-[var(--accent-soft)] font-medium text-[var(--label-primary)]'
                              : 'border-[var(--separator)] bg-[var(--bg-surface-secondary)]/60 text-[var(--label-secondary)] hover:text-[var(--label-primary)]'
                          }`}
                        >
                          <span
                            className={`flex h-3.5 w-3.5 items-center justify-center rounded border ${
                              isChecked
                                ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-contrast)]'
                                : 'border-[var(--label-tertiary)]'
                            }`}
                          >
                            {isChecked && <Check className="h-2.5 w-2.5" />}
                          </span>
                          <span>{tool.name}</span>
                          {!tool.enabled && (
                            <span className="text-[0.6875rem] text-[var(--label-tertiary)]">
                              （已禁用）
                            </span>
                          )}
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>

              <label className="flex min-h-[16rem] flex-1 flex-col space-y-1.5">
                <span className="flex items-center justify-between text-[0.8125rem] font-medium text-[var(--label-secondary)]">
                  <span>系统提示词（支持 Markdown / 纯文本）</span>
                  <span className="font-mono text-[0.75rem] tabular-nums text-[var(--label-tertiary)]">
                    {promptLineCount} 行 · {promptCharCount} 字符
                  </span>
                </span>
                <textarea
                  value={selectedPersona.prompt}
                  onChange={(e) => handleUpdateField('prompt', e.target.value)}
                  placeholder="在此输入发送给模型的 System Instructions..."
                  spellCheck={false}
                  className="apple-input min-h-[14rem] flex-1 resize-none bg-[var(--bg-surface)] p-4 font-mono text-[0.8125rem] leading-relaxed"
                />
              </label>
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
