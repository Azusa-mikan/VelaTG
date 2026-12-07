import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  Eye,
  EyeOff,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Server,
  Terminal,
  Trash2,
  Wrench,
} from 'lucide-react'

import {
  fetchToolsConfig,
  updateFileToolsConfig,
  updateImageGenToolConfig,
  updateSSHToolConfig,
  updateTerminalToolConfig,
} from '../api'
import type {
  FileToolsConfig,
  ImageGenToolConfig,
  SSHProfile,
  SSHToolConfig,
  TerminalToolConfig,
  ToolCatalogItem,
  ToolsConfigResponse,
} from '../api'

function cloneTerminalConfig(cfg: TerminalToolConfig): TerminalToolConfig {
  return { ...cfg }
}

function cloneFileToolsConfig(cfg: FileToolsConfig): FileToolsConfig {
  return { ...cfg }
}

function cloneSSHConfig(cfg: SSHToolConfig): SSHToolConfig {
  return {
    ...cfg,
    profiles: cfg.profiles.map((p) => ({ ...p })),
  }
}

function cloneImageGenConfig(cfg: ImageGenToolConfig): ImageGenToolConfig {
  return { ...cfg }
}

function terminalConfigEqual(
  a: TerminalToolConfig | null,
  b: TerminalToolConfig | null,
): boolean {
  if (!a || !b) return a === b
  return (
    a.enabled === b.enabled &&
    a.workspace_root === b.workspace_root &&
    a.shell === b.shell &&
    a.timeout_seconds === b.timeout_seconds
  )
}

function fileToolsConfigEqual(
  a: FileToolsConfig | null,
  b: FileToolsConfig | null,
): boolean {
  if (!a || !b) return a === b
  return (
    a.enabled === b.enabled &&
    a.read_enabled === b.read_enabled &&
    a.write_enabled === b.write_enabled &&
    a.edit_enabled === b.edit_enabled &&
    a.restrict_to_workspace === b.restrict_to_workspace &&
    a.max_lines === b.max_lines &&
    a.max_chars === b.max_chars &&
    a.max_media_bytes === b.max_media_bytes &&
    a.max_diff_chars === b.max_diff_chars
  )
}

function sshConfigEqual(
  a: SSHToolConfig | null,
  b: SSHToolConfig | null,
): boolean {
  if (!a || !b) return a === b
  if (
    a.enabled !== b.enabled ||
    a.timeout_seconds !== b.timeout_seconds ||
    a.profiles.length !== b.profiles.length
  ) {
    return false
  }
  return a.profiles.every((pa, idx) => {
    const pb = b.profiles[idx]
    return (
      pa.name === pb.name &&
      pa.host === pb.host &&
      pa.port === pb.port &&
      pa.username === pb.username &&
      pa.auth_type === pb.auth_type &&
      pa.key_path === pb.key_path &&
      pa.password === pb.password &&
      pa.description === pb.description
    )
  })
}

function imageGenConfigEqual(
  a: ImageGenToolConfig | null,
  b: ImageGenToolConfig | null,
): boolean {
  if (!a || !b) return a === b
  return (
    a.enabled === b.enabled &&
    a.base_url === b.base_url &&
    a.api_key === b.api_key &&
    a.model === b.model &&
    a.default_size === b.default_size &&
    a.timeout_seconds === b.timeout_seconds
  )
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

function renderToolIcon(toolId: string) {
  if (toolId === 'file_tools') return <FileText className="h-4 w-4" />
  if (toolId === 'ssh') return <Server className="h-4 w-4" />
  if (toolId === 'image_gen') return <ImageIcon className="h-4 w-4" />
  return <Terminal className="h-4 w-4" />
}

export function ToolsPanel() {
  const [catalog, setCatalog] = useState<ToolCatalogItem[]>([])

  const [serverTerminal, setServerTerminal] =
    useState<TerminalToolConfig | null>(null)
  const [draftTerminal, setDraftTerminal] =
    useState<TerminalToolConfig | null>(null)

  const [serverFileTools, setServerFileTools] =
    useState<FileToolsConfig | null>(null)
  const [draftFileTools, setDraftFileTools] =
    useState<FileToolsConfig | null>(null)

  const [serverSSH, setServerSSH] = useState<SSHToolConfig | null>(null)
  const [draftSSH, setDraftSSH] = useState<SSHToolConfig | null>(null)

  const [serverImageGen, setServerImageGen] =
    useState<ImageGenToolConfig | null>(null)
  const [draftImageGen, setDraftImageGen] =
    useState<ImageGenToolConfig | null>(null)

  const [showImageApiKey, setShowImageApiKey] = useState<boolean>(false)
  const [resolvedWorkspaceRoot, setResolvedWorkspaceRoot] =
    useState<string>('')
  const [selectedToolId, setSelectedToolId] = useState<string>('terminal')
  const [searchQuery, setSearchQuery] = useState<string>('')

  const [loading, setLoading] = useState<boolean>(true)
  const [refreshing, setRefreshing] = useState<boolean>(false)
  const [saving, setSaving] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const abortRef = useRef<AbortController | null>(null)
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

  const applyResponse = useCallback((data: ToolsConfigResponse) => {
    setCatalog(data.catalog)
    setServerTerminal(cloneTerminalConfig(data.terminal))
    setDraftTerminal(cloneTerminalConfig(data.terminal))
    setServerFileTools(cloneFileToolsConfig(data.file_tools))
    setDraftFileTools(cloneFileToolsConfig(data.file_tools))
    setServerSSH(cloneSSHConfig(data.ssh))
    setDraftSSH(cloneSSHConfig(data.ssh))
    setServerImageGen(cloneImageGenConfig(data.image_gen))
    setDraftImageGen(cloneImageGenConfig(data.image_gen))
    setResolvedWorkspaceRoot(data.resolved_workspace_root)
    setSelectedToolId((prev) => {
      if (data.catalog.some((item) => item.id === prev)) return prev
      return data.catalog[0]?.id ?? 'terminal'
    })
    setError(null)
  }, [])

  const loadConfig = useCallback(
    async (isRefresh = false) => {
      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller

      if (isRefresh) {
        setRefreshing(true)
      }

      try {
        const data = await fetchToolsConfig(controller.signal)
        applyResponse(data)
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return
        }
        const message =
          err instanceof Error ? err.message : '无法加载工具配置'
        setError(message)
      } finally {
        if (abortRef.current === controller) {
          setLoading(false)
          setRefreshing(false)
        }
      }
    },
    [applyResponse],
  )

  useEffect(() => {
    const controller = new AbortController()
    abortRef.current = controller

    fetchToolsConfig(controller.signal)
      .then((data) => {
        applyResponse(data)
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return
        }
        const message =
          err instanceof Error ? err.message : '无法加载工具配置'
        setError(message)
      })
      .finally(() => {
        if (abortRef.current === controller) {
          setLoading(false)
        }
      })

    return () => {
      abortRef.current?.abort()
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current)
      }
    }
  }, [applyResponse])

  const filteredCatalog = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return catalog
    return catalog.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        item.id.toLowerCase().includes(q) ||
        item.tool_name.toLowerCase().includes(q) ||
        item.category.toLowerCase().includes(q),
    )
  }, [catalog, searchQuery])

  const selectedTool = useMemo(
    () => catalog.find((item) => item.id === selectedToolId) ?? null,
    [catalog, selectedToolId],
  )

  const isDirty = useMemo(() => {
    if (selectedToolId === 'terminal') {
      return !terminalConfigEqual(draftTerminal, serverTerminal)
    }
    if (selectedToolId === 'file_tools') {
      return !fileToolsConfigEqual(draftFileTools, serverFileTools)
    }
    if (selectedToolId === 'ssh') {
      return !sshConfigEqual(draftSSH, serverSSH)
    }
    if (selectedToolId === 'image_gen') {
      return !imageGenConfigEqual(draftImageGen, serverImageGen)
    }
    return false
  }, [
    draftFileTools,
    draftImageGen,
    draftSSH,
    draftTerminal,
    selectedToolId,
    serverFileTools,
    serverImageGen,
    serverSSH,
    serverTerminal,
  ])

  const currentEnabled = useMemo(() => {
    if (selectedToolId === 'terminal') return draftTerminal?.enabled ?? false
    if (selectedToolId === 'file_tools') return draftFileTools?.enabled ?? false
    if (selectedToolId === 'ssh') return draftSSH?.enabled ?? false
    if (selectedToolId === 'image_gen') return draftImageGen?.enabled ?? false
    return false
  }, [draftFileTools, draftImageGen, draftSSH, draftTerminal, selectedToolId])

  const handleToggleEnabled = useCallback(
    (nextChecked: boolean) => {
      if (selectedToolId === 'terminal') {
        setDraftTerminal((prev) =>
          prev ? { ...prev, enabled: nextChecked } : prev,
        )
      } else if (selectedToolId === 'file_tools') {
        setDraftFileTools((prev) =>
          prev ? { ...prev, enabled: nextChecked } : prev,
        )
      } else if (selectedToolId === 'ssh') {
        setDraftSSH((prev) =>
          prev ? { ...prev, enabled: nextChecked } : prev,
        )
      } else if (selectedToolId === 'image_gen') {
        setDraftImageGen((prev) =>
          prev ? { ...prev, enabled: nextChecked } : prev,
        )
      }
    },
    [selectedToolId],
  )

  const handleSave = useCallback(async () => {
    if (saving) return

    if (selectedToolId === 'terminal') {
      if (!draftTerminal) return
      const workspaceRoot = draftTerminal.workspace_root.trim()
      const shell = draftTerminal.shell.trim()
      if (!workspaceRoot) {
        setError('工作区根目录不能为空')
        return
      }
      if (!shell) {
        setError('Shell 路径不能为空')
        return
      }
      setSaving(true)
      setError(null)
      try {
        const updated = await updateTerminalToolConfig({
          enabled: draftTerminal.enabled,
          workspace_root: workspaceRoot,
          shell,
          timeout_seconds: Math.min(
            300,
            Math.max(1, Math.round(draftTerminal.timeout_seconds || 30)),
          ),
        })
        applyResponse(updated)
        showNotice('终端工具配置已保存并即时生效')
      } catch (err) {
        setError(err instanceof Error ? err.message : '保存终端配置失败')
      } finally {
        setSaving(false)
      }
      return
    }

    if (selectedToolId === 'file_tools') {
      if (!draftFileTools) return
      setSaving(true)
      setError(null)
      try {
        const updated = await updateFileToolsConfig({
          enabled: draftFileTools.enabled,
          read_enabled: draftFileTools.read_enabled,
          write_enabled: draftFileTools.write_enabled,
          edit_enabled: draftFileTools.edit_enabled,
          restrict_to_workspace: draftFileTools.restrict_to_workspace,
          max_lines: Math.min(
            5000,
            Math.max(20, Math.round(Number(draftFileTools.max_lines) || 500)),
          ),
          max_chars: Math.min(
            200000,
            Math.max(1000, Math.round(Number(draftFileTools.max_chars) || 32000)),
          ),
          max_media_bytes: Math.min(
            20 * 1024 * 1024,
            Math.max(
              65536,
              Math.round(Number(draftFileTools.max_media_bytes) || 10 * 1024 * 1024),
            ),
          ),
          max_diff_chars: Math.min(
            100000,
            Math.max(500, Math.round(Number(draftFileTools.max_diff_chars) || 8000)),
          ),
        })
        applyResponse(updated)
        showNotice('文件工具配置已保存并即时生效')
      } catch (err) {
        setError(err instanceof Error ? err.message : '保存文件工具配置失败')
      } finally {
        setSaving(false)
      }
      return
    }

    if (selectedToolId === 'ssh') {
      if (!draftSSH) return
      const normalizedProfiles: SSHProfile[] = draftSSH.profiles.map((p) => ({
        name: p.name.trim(),
        host: p.host.trim(),
        port: Math.min(65535, Math.max(1, Math.round(Number(p.port) || 22))),
        username: p.username.trim() || 'root',
        auth_type: p.auth_type,
        key_path: p.key_path.trim(),
        password: p.password,
        description: p.description.trim(),
      }))

      const seenNames = new Set<string>()
      for (const p of normalizedProfiles) {
        if (!p.name) {
          setError('存在名称为空的 SSH Profile')
          return
        }
        if (!p.host) {
          setError(`Profile "${p.name}" 的主机地址不能为空`)
          return
        }
        if (seenNames.has(p.name)) {
          setError(`SSH Profile 名称重复：${p.name}`)
          return
        }
        seenNames.add(p.name)
      }

      setSaving(true)
      setError(null)
      try {
        const updated = await updateSSHToolConfig({
          enabled: draftSSH.enabled,
          timeout_seconds: Math.min(
            300,
            Math.max(1, Math.round(Number(draftSSH.timeout_seconds) || 30)),
          ),
          profiles: normalizedProfiles,
        })
        applyResponse(updated)
        showNotice('SSH 工具配置已保存并即时生效')
      } catch (err) {
        setError(err instanceof Error ? err.message : '保存 SSH 配置失败')
      } finally {
        setSaving(false)
      }
      return
    }

    if (selectedToolId === 'image_gen') {
      if (!draftImageGen) return
      const baseUrl = draftImageGen.base_url.trim().replace(/\/+$/, '')
      const model = draftImageGen.model.trim()
      if (!baseUrl) {
        setError('生图接口 Base URL 不能为空')
        return
      }
      if (!model) {
        setError('生图模型名称不能为空')
        return
      }

      setSaving(true)
      setError(null)
      try {
        const updated = await updateImageGenToolConfig({
          enabled: draftImageGen.enabled,
          base_url: baseUrl,
          api_key: draftImageGen.api_key.trim(),
          model,
          default_size: draftImageGen.default_size.trim(),
          timeout_seconds: Math.min(
            600,
            Math.max(10, Math.round(Number(draftImageGen.timeout_seconds) || 120)),
          ),
        })
        applyResponse(updated)
        showNotice('图片生成工具配置已保存并即时生效')
      } catch (err) {
        setError(err instanceof Error ? err.message : '保存生图配置失败')
      } finally {
        setSaving(false)
      }
    }
  }, [
    applyResponse,
    draftFileTools,
    draftImageGen,
    draftSSH,
    draftTerminal,
    saving,
    selectedToolId,
    showNotice,
  ])

  const handleReset = useCallback(() => {
    if (selectedToolId === 'terminal' && serverTerminal) {
      setDraftTerminal(cloneTerminalConfig(serverTerminal))
    } else if (selectedToolId === 'file_tools' && serverFileTools) {
      setDraftFileTools(cloneFileToolsConfig(serverFileTools))
    } else if (selectedToolId === 'ssh' && serverSSH) {
      setDraftSSH(cloneSSHConfig(serverSSH))
    } else if (selectedToolId === 'image_gen' && serverImageGen) {
      setDraftImageGen(cloneImageGenConfig(serverImageGen))
    }
    setError(null)
  }, [
    selectedToolId,
    serverFileTools,
    serverImageGen,
    serverSSH,
    serverTerminal,
  ])

  const handleAddSSHProfile = useCallback(() => {
    setDraftSSH((prev) => {
      if (!prev) return prev
      const existing = new Set(prev.profiles.map((p) => p.name))
      let idx = prev.profiles.length + 1
      let candidate = `server-${idx}`
      while (existing.has(candidate)) {
        idx += 1
        candidate = `server-${idx}`
      }
      return {
        ...prev,
        profiles: [
          ...prev.profiles,
          {
            name: candidate,
            host: '',
            port: 22,
            username: 'root',
            auth_type: 'key',
            key_path: '~/.ssh/id_ed25519',
            password: '',
            description: '',
          },
        ],
      }
    })
  }, [])

  const handleUpdateSSHProfile = useCallback(
    (index: number, patch: Partial<SSHProfile>) => {
      setDraftSSH((prev) => {
        if (!prev) return prev
        const nextProfiles = prev.profiles.map((item, idx) =>
          idx === index ? { ...item, ...patch } : item,
        )
        return { ...prev, profiles: nextProfiles }
      })
    },
    [],
  )

  const handleRemoveSSHProfile = useCallback((index: number) => {
    setDraftSSH((prev) => {
      if (!prev) return prev
      return {
        ...prev,
        profiles: prev.profiles.filter((_, idx) => idx !== index),
      }
    })
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        if (isDirty && !saving) {
          void handleSave()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [handleSave, isDirty, saving])

  const liveEnabledFor = (item: ToolCatalogItem): boolean => {
    if (item.id === 'terminal' && draftTerminal) return draftTerminal.enabled
    if (item.id === 'file_tools' && draftFileTools) return draftFileTools.enabled
    if (item.id === 'ssh' && draftSSH) return draftSSH.enabled
    if (item.id === 'image_gen' && draftImageGen) return draftImageGen.enabled
    return item.enabled
  }

  return (
    <section className="apple-card grid min-h-[34rem] grid-cols-1 overflow-hidden lg:h-[calc(100vh-11.5rem)] lg:grid-cols-[18rem_minmax(0,1fr)]">
      {/* Left column: Tool catalog */}
      <div className="flex min-h-0 flex-col border-b border-[var(--separator)] lg:border-b-0 lg:border-r">
        <div className="flex items-center justify-between border-b border-[var(--separator)] px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="text-[0.875rem] font-semibold text-[var(--label-primary)]">
              工具列表
            </span>
            <span className="rounded-full bg-[var(--bg-surface-secondary)] px-2 py-0.5 font-mono text-[0.6875rem] tabular-nums text-[var(--label-secondary)]">
              {catalog.length}
            </span>
          </div>

          <button
            type="button"
            onClick={() => void loadConfig(true)}
            disabled={refreshing}
            className="apple-btn-secondary apple-focus-ring h-7 px-2.5 text-[0.75rem]"
          >
            <RefreshCw
              className={`h-3 w-3 text-[var(--accent)] ${
                refreshing ? 'animate-spin' : ''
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
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索工具名称或标识"
              className="apple-input py-1.5 pl-8 pr-3 text-[0.8125rem]"
            />
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {loading ? (
            <div className="px-3 py-6 text-[0.8125rem] text-[var(--label-tertiary)]">
              正在加载工具列表...
            </div>
          ) : filteredCatalog.length === 0 ? (
            <div className="px-3 py-8 text-center text-[0.8125rem] text-[var(--label-tertiary)]">
              {searchQuery.trim() ? '没有匹配的工具' : '暂无可用工具'}
            </div>
          ) : (
            <div className="space-y-1">
              {filteredCatalog.map((item) => {
                const isSelected = selectedToolId === item.id
                const liveEnabled = liveEnabledFor(item)
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setSelectedToolId(item.id)
                      setError(null)
                    }}
                    className={`apple-focus-ring flex w-full items-start gap-3 rounded-xl px-3 py-2.5 text-left transition-colors ${
                      isSelected
                        ? 'bg-[var(--accent-soft)] text-[var(--label-primary)]'
                        : 'hover:bg-[var(--bg-surface-hover)]'
                    }`}
                  >
                    <div
                      className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${
                        isSelected
                          ? 'bg-[var(--accent)] text-[var(--accent-contrast)]'
                          : 'bg-[var(--bg-surface-secondary)] text-[var(--label-primary)]'
                      }`}
                    >
                      {renderToolIcon(item.id)}
                    </div>

                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span
                            className={`h-2 w-2 shrink-0 rounded-full ${
                              liveEnabled
                                ? 'bg-[var(--status-green)]'
                                : 'bg-[var(--label-tertiary)]'
                            }`}
                          />
                          <span className="truncate text-[0.8125rem] font-medium text-[var(--label-primary)]">
                            {item.name}
                          </span>
                        </span>
                        <span className="shrink-0 rounded-md bg-[var(--bg-surface-secondary)] px-1.5 py-0.5 text-[0.6875rem] text-[var(--label-secondary)]">
                          {item.category}
                        </span>
                      </div>

                      <div className="truncate font-mono text-[0.6875rem] text-[var(--label-tertiary)]">
                        {item.tool_name}
                      </div>
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      </div>

      {/* Right column: Selected tool settings */}
      <div className="min-h-0 overflow-y-auto bg-[var(--bg-inset)] p-6">
        {loading && !draftTerminal ? (
          <div className="flex h-full items-center justify-center text-[0.8125rem] text-[var(--label-tertiary)]">
            正在加载工具详情...
          </div>
        ) : !selectedTool ? (
          <div className="flex h-full flex-col items-center justify-center text-center">
            <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-2xl bg-[var(--bg-surface-secondary)] text-[var(--label-tertiary)]">
              <Wrench className="h-5 w-5" />
            </div>
            <div className="text-[0.8125rem] text-[var(--label-tertiary)]">
              从左侧选择一个工具查看配置
            </div>
          </div>
        ) : (
          <div className="mx-auto max-w-3xl space-y-5">
            {/* Header */}
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-[1.0625rem] font-semibold tracking-tight text-[var(--label-primary)]">
                    {selectedTool.name}
                  </h2>
                  <span className="rounded-md bg-[var(--bg-surface-secondary)] px-2 py-0.5 font-mono text-[0.6875rem] text-[var(--label-secondary)]">
                    {selectedTool.id} · {selectedTool.tool_name}
                  </span>
                  {isDirty && (
                    <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--accent)]">
                      未保存
                    </span>
                  )}
                </div>
                <p className="text-[0.8125rem] text-[var(--label-secondary)]">
                  {selectedTool.description}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <div className="flex items-center gap-2 rounded-xl border border-[var(--separator)] bg-[var(--bg-surface)] px-3 py-1.5">
                  <span className="text-[0.75rem] font-medium text-[var(--label-secondary)]">
                    {currentEnabled ? '全局开启' : '全局关闭'}
                  </span>
                  <AppleSwitch
                    checked={currentEnabled}
                    label={`切换${selectedTool.name}开关`}
                    onChange={handleToggleEnabled}
                  />
                </div>

                {isDirty && (
                  <button
                    type="button"
                    onClick={handleReset}
                    disabled={saving}
                    className="apple-btn-secondary apple-focus-ring h-8 px-3 text-[0.75rem]"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>撤销</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => void handleSave()}
                  disabled={!isDirty || saving}
                  className="apple-btn-primary apple-focus-ring h-8 px-3.5 text-[0.75rem]"
                >
                  <Save className="h-3.5 w-3.5" />
                  <span>{saving ? '保存中...' : '保存配置'}</span>
                </button>
              </div>
            </div>

            {error && (
              <div className="apple-inset flex items-start gap-2 border-[var(--status-red)]/35 bg-[var(--status-red-soft)] px-3.5 py-2.5 text-[0.75rem] text-[var(--status-red)]">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            {notice && (
              <div className="apple-inset border-[var(--status-green)]/30 bg-[var(--status-green-soft)] px-3.5 py-2 text-[0.75rem] text-[var(--status-green)]">
                {notice}
              </div>
            )}

            {/* Terminal settings */}
            {selectedToolId === 'terminal' && draftTerminal && (
              <div className="apple-inset space-y-3.5 p-4">
                <div className="flex items-center gap-2 text-[0.8125rem] font-semibold text-[var(--label-primary)]">
                  <FolderOpen className="h-4 w-4 text-[var(--accent)]" />
                  <span>会话工作区</span>
                </div>

                <label className="block space-y-1.5">
                  <span className="block text-[0.75rem] font-medium text-[var(--label-secondary)]">
                    工作区根目录
                  </span>
                  <input
                    type="text"
                    value={draftTerminal.workspace_root}
                    onChange={(e) =>
                      setDraftTerminal((prev) =>
                        prev ? { ...prev, workspace_root: e.target.value } : prev,
                      )
                    }
                    placeholder="~/.local/share/VelaTG/workspace"
                    className="apple-input bg-[var(--bg-surface)] px-3 py-2 font-mono text-[0.8125rem]"
                  />
                </label>

                <div className="space-y-1.5 rounded-lg border border-[var(--separator)] bg-[var(--bg-surface)] px-3 py-2.5 text-[0.75rem]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[var(--label-secondary)]">
                      当前解析根路径
                    </span>
                    <code className="font-mono text-[var(--label-primary)]">
                      {resolvedWorkspaceRoot || draftTerminal.workspace_root}
                    </code>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[var(--label-secondary)]">
                      会话目录分层
                    </span>
                    <code className="font-mono text-[var(--label-primary)]">
                      {`${resolvedWorkspaceRoot || draftTerminal.workspace_root}/<用户ID>/<会话ID>`}
                    </code>
                  </div>
                  <div className="pt-0.5 text-[var(--label-tertiary)]">
                    首次执行命令时自动创建对应会话目录；删除或清空会话时将保留磁盘工作区文件。
                  </div>
                </div>
              </div>
            )}

            {/* File tools settings */}
            {selectedToolId === 'file_tools' && draftFileTools && (
              <>
                <div className="apple-inset space-y-3 p-4">
                  <div className="flex items-center gap-2 text-[0.8125rem] font-semibold text-[var(--label-primary)]">
                    <FileText className="h-4 w-4 text-[var(--accent)]" />
                    <span>子工具开关</span>
                  </div>

                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                    <div className="flex items-center justify-between gap-2 rounded-xl border border-[var(--separator)] bg-[var(--bg-surface)] px-3 py-2.5">
                      <div className="min-w-0">
                        <div className="text-[0.8125rem] font-medium text-[var(--label-primary)]">
                          读取文件
                        </div>
                        <div className="font-mono text-[0.6875rem] text-[var(--label-tertiary)]">
                          read_file
                        </div>
                      </div>
                      <AppleSwitch
                        checked={draftFileTools.read_enabled}
                        label="切换读取文件开关"
                        onChange={(nextChecked) =>
                          setDraftFileTools((prev) =>
                            prev ? { ...prev, read_enabled: nextChecked } : prev,
                          )
                        }
                      />
                    </div>

                    <div className="flex items-center justify-between gap-2 rounded-xl border border-[var(--separator)] bg-[var(--bg-surface)] px-3 py-2.5">
                      <div className="min-w-0">
                        <div className="text-[0.8125rem] font-medium text-[var(--label-primary)]">
                          写入文件
                        </div>
                        <div className="font-mono text-[0.6875rem] text-[var(--label-tertiary)]">
                          write_file
                        </div>
                      </div>
                      <AppleSwitch
                        checked={draftFileTools.write_enabled}
                        label="切换写入文件开关"
                        onChange={(nextChecked) =>
                          setDraftFileTools((prev) =>
                            prev ? { ...prev, write_enabled: nextChecked } : prev,
                          )
                        }
                      />
                    </div>

                    <div className="flex items-center justify-between gap-2 rounded-xl border border-[var(--separator)] bg-[var(--bg-surface)] px-3 py-2.5">
                      <div className="min-w-0">
                        <div className="text-[0.8125rem] font-medium text-[var(--label-primary)]">
                          编辑文件
                        </div>
                        <div className="font-mono text-[0.6875rem] text-[var(--label-tertiary)]">
                          edit_file
                        </div>
                      </div>
                      <AppleSwitch
                        checked={draftFileTools.edit_enabled}
                        label="切换编辑文件开关"
                        onChange={(nextChecked) =>
                          setDraftFileTools((prev) =>
                            prev ? { ...prev, edit_enabled: nextChecked } : prev,
                          )
                        }
                      />
                    </div>
                  </div>
                </div>

                <div className="apple-inset space-y-3.5 p-4">
                  <div className="flex items-center gap-2 text-[0.8125rem] font-semibold text-[var(--label-primary)]">
                    <FolderOpen className="h-4 w-4 text-[var(--accent)]" />
                    <span>访问范围与输出限制</span>
                  </div>

                  <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--separator)] bg-[var(--bg-surface)] px-3.5 py-2.5">
                    <div className="space-y-0.5">
                      <div className="text-[0.8125rem] font-medium text-[var(--label-primary)]">
                        仅限操作当前会话工作区
                      </div>
                      <div className="text-[0.75rem] text-[var(--label-tertiary)]">
                        关闭时允许按绝对路径读写宿主机文件，开启后所有读写编辑均限制在会话工作区目录内。
                      </div>
                    </div>
                    <AppleSwitch
                      checked={draftFileTools.restrict_to_workspace}
                      label="切换仅限工作区操作"
                      onChange={(nextChecked) =>
                        setDraftFileTools((prev) =>
                          prev
                            ? { ...prev, restrict_to_workspace: nextChecked }
                            : prev,
                        )
                      }
                    />
                  </div>

                  <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
                    <label className="block space-y-1.5">
                      <span className="block text-[0.75rem] font-medium text-[var(--label-secondary)]">
                        读取最大行数（20-5000）
                      </span>
                      <input
                        type="number"
                        min={20}
                        max={5000}
                        value={draftFileTools.max_lines}
                        onChange={(e) =>
                          setDraftFileTools((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  max_lines: Number(e.target.value) || 500,
                                }
                              : prev,
                          )
                        }
                        className="apple-input bg-[var(--bg-surface)] px-3 py-2 font-mono text-[0.8125rem]"
                      />
                    </label>

                    <label className="block space-y-1.5">
                      <span className="block text-[0.75rem] font-medium text-[var(--label-secondary)]">
                        读取最大字符数
                      </span>
                      <input
                        type="number"
                        min={1000}
                        max={200000}
                        value={draftFileTools.max_chars}
                        onChange={(e) =>
                          setDraftFileTools((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  max_chars: Number(e.target.value) || 32000,
                                }
                              : prev,
                          )
                        }
                        className="apple-input bg-[var(--bg-surface)] px-3 py-2 font-mono text-[0.8125rem]"
                      />
                    </label>

                    <label className="block space-y-1.5">
                      <span className="block text-[0.75rem] font-medium text-[var(--label-secondary)]">
                        编辑 Diff 最大字符数
                      </span>
                      <input
                        type="number"
                        min={500}
                        max={100000}
                        value={draftFileTools.max_diff_chars}
                        onChange={(e) =>
                          setDraftFileTools((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  max_diff_chars: Number(e.target.value) || 8000,
                                }
                              : prev,
                          )
                        }
                        className="apple-input bg-[var(--bg-surface)] px-3 py-2 font-mono text-[0.8125rem]"
                      />
                    </label>
                  </div>
                </div>
              </>
            )}

            {/* SSH settings */}
            {selectedToolId === 'ssh' && draftSSH && (
              <>
                <div className="apple-inset space-y-3.5 p-4">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-[0.8125rem] font-semibold text-[var(--label-primary)]">
                      <Server className="h-4 w-4 text-[var(--accent)]" />
                      <span>连接配置（Profiles）</span>
                    </div>
                    <button
                      type="button"
                      onClick={handleAddSSHProfile}
                      className="apple-btn-secondary apple-focus-ring h-7 px-2.5 text-[0.75rem]"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>新增 Profile</span>
                    </button>
                  </div>

                  {draftSSH.profiles.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-[var(--separator)] bg-[var(--bg-surface)] px-4 py-6 text-center text-[0.75rem] text-[var(--label-tertiary)]">
                      暂无 SSH Profile，点击右上角「新增 Profile」添加远程主机配置。
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {draftSSH.profiles.map((prof, idx) => (
                        <div
                          key={idx}
                          className="space-y-3 rounded-xl border border-[var(--separator)] bg-[var(--bg-surface)] p-3.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-[0.75rem] font-medium text-[var(--label-primary)]">
                              {prof.name.trim() || `Profile #${idx + 1}`}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleRemoveSSHProfile(idx)}
                              className="apple-focus-ring inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[0.75rem] text-[var(--status-red)] hover:bg-[var(--status-red-soft)]"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              <span>删除</span>
                            </button>
                          </div>

                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <label className="block space-y-1">
                              <span className="block text-[0.75rem] text-[var(--label-secondary)]">
                                Profile 名称（工具参数 profile）
                              </span>
                              <input
                                type="text"
                                value={prof.name}
                                onChange={(e) =>
                                  handleUpdateSSHProfile(idx, {
                                    name: e.target.value,
                                  })
                                }
                                placeholder="prod-node"
                                className="apple-input bg-[var(--bg-inset)] px-2.5 py-1.5 font-mono text-[0.8125rem]"
                              />
                            </label>

                            <label className="block space-y-1">
                              <span className="block text-[0.75rem] text-[var(--label-secondary)]">
                                备注说明（展示给模型识别用途）
                              </span>
                              <input
                                type="text"
                                value={prof.description}
                                onChange={(e) =>
                                  handleUpdateSSHProfile(idx, {
                                    description: e.target.value,
                                  })
                                }
                                placeholder="香港 VPS / Docker 宿主机"
                                className="apple-input bg-[var(--bg-inset)] px-2.5 py-1.5 text-[0.8125rem]"
                              />
                            </label>

                            <label className="block space-y-1">
                              <span className="block text-[0.75rem] text-[var(--label-secondary)]">
                                主机地址
                              </span>
                              <input
                                type="text"
                                value={prof.host}
                                onChange={(e) =>
                                  handleUpdateSSHProfile(idx, {
                                    host: e.target.value,
                                  })
                                }
                                placeholder="192.168.1.10"
                                className="apple-input bg-[var(--bg-inset)] px-2.5 py-1.5 font-mono text-[0.8125rem]"
                              />
                            </label>

                            <div className="grid grid-cols-2 gap-2.5">
                              <label className="block space-y-1">
                                <span className="block text-[0.75rem] text-[var(--label-secondary)]">
                                  端口
                                </span>
                                <input
                                  type="number"
                                  min={1}
                                  max={65535}
                                  value={prof.port}
                                  onChange={(e) =>
                                    handleUpdateSSHProfile(idx, {
                                      port: Number(e.target.value) || 22,
                                    })
                                  }
                                  className="apple-input bg-[var(--bg-inset)] px-2.5 py-1.5 font-mono text-[0.8125rem]"
                                />
                              </label>

                              <label className="block space-y-1">
                                <span className="block text-[0.75rem] text-[var(--label-secondary)]">
                                  用户名
                                </span>
                                <input
                                  type="text"
                                  value={prof.username}
                                  onChange={(e) =>
                                    handleUpdateSSHProfile(idx, {
                                      username: e.target.value,
                                    })
                                  }
                                  placeholder="root"
                                  className="apple-input bg-[var(--bg-inset)] px-2.5 py-1.5 font-mono text-[0.8125rem]"
                                />
                              </label>
                            </div>

                            <label className="block space-y-1">
                              <span className="block text-[0.75rem] text-[var(--label-secondary)]">
                                认证方式
                              </span>
                              <select
                                value={prof.auth_type}
                                onChange={(e) =>
                                  handleUpdateSSHProfile(idx, {
                                    auth_type:
                                      e.target.value === 'password'
                                        ? 'password'
                                        : 'key',
                                  })
                                }
                                className="apple-input bg-[var(--bg-inset)] px-2.5 py-1.5 text-[0.8125rem]"
                              >
                                <option value="key">私钥认证（key）</option>
                                <option value="password">密码认证（password）</option>
                              </select>
                            </label>

                            {prof.auth_type === 'key' ? (
                              <label className="block space-y-1">
                                <span className="block text-[0.75rem] text-[var(--label-secondary)]">
                                  私钥路径（留空则用默认密钥）
                                </span>
                                <input
                                  type="text"
                                  value={prof.key_path}
                                  onChange={(e) =>
                                    handleUpdateSSHProfile(idx, {
                                      key_path: e.target.value,
                                    })
                                  }
                                  placeholder="~/.ssh/id_ed25519"
                                  className="apple-input bg-[var(--bg-inset)] px-2.5 py-1.5 font-mono text-[0.8125rem]"
                                />
                              </label>
                            ) : (
                              <label className="block space-y-1">
                                <span className="block text-[0.75rem] text-[var(--label-secondary)]">
                                  登录密码
                                </span>
                                <input
                                  type="password"
                                  value={prof.password}
                                  onChange={(e) =>
                                    handleUpdateSSHProfile(idx, {
                                      password: e.target.value,
                                    })
                                  }
                                  placeholder="输入 SSH 密码"
                                  className="apple-input bg-[var(--bg-inset)] px-2.5 py-1.5 font-mono text-[0.8125rem]"
                                />
                              </label>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="apple-inset p-4">
                  <label className="block space-y-1.5">
                    <span className="block text-[0.75rem] font-medium text-[var(--label-secondary)]">
                      命令超时（秒，1-300）
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={300}
                      value={draftSSH.timeout_seconds}
                      onChange={(e) =>
                        setDraftSSH((prev) =>
                          prev
                            ? {
                                ...prev,
                                timeout_seconds: Number(e.target.value) || 30,
                              }
                            : prev,
                        )
                      }
                      className="apple-input bg-[var(--bg-surface)] px-3 py-2 font-mono text-[0.8125rem]"
                    />
                  </label>
                </div>
              </>
            )}

            {/* Image generation settings */}
            {selectedToolId === 'image_gen' && draftImageGen && (
              <div className="apple-inset space-y-3.5 p-4">
                <div className="flex items-center gap-2 text-[0.8125rem] font-semibold text-[var(--label-primary)]">
                  <ImageIcon className="h-4 w-4 text-[var(--accent)]" />
                  <span>OpenAI 兼容生图接口</span>
                </div>

                <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                  <label className="block space-y-1.5 sm:col-span-2">
                    <span className="block text-[0.75rem] font-medium text-[var(--label-secondary)]">
                      Base URL（自动拼接 /images/generations）
                    </span>
                    <input
                      type="text"
                      value={draftImageGen.base_url}
                      onChange={(e) =>
                        setDraftImageGen((prev) =>
                          prev ? { ...prev, base_url: e.target.value } : prev,
                        )
                      }
                      placeholder="https://api.openai.com/v1"
                      className="apple-input bg-[var(--bg-surface)] px-3 py-2 font-mono text-[0.8125rem]"
                    />
                  </label>

                  <label className="block space-y-1.5 sm:col-span-2">
                    <span className="block text-[0.75rem] font-medium text-[var(--label-secondary)]">
                      API Key
                    </span>
                    <div className="relative flex items-center">
                      <input
                        type={showImageApiKey ? 'text' : 'password'}
                        value={draftImageGen.api_key}
                        onChange={(e) =>
                          setDraftImageGen((prev) =>
                            prev ? { ...prev, api_key: e.target.value } : prev,
                          )
                        }
                        placeholder="sk-..."
                        className="apple-input bg-[var(--bg-surface)] py-2 pl-3 pr-10 font-mono text-[0.8125rem]"
                      />
                      <button
                        type="button"
                        onClick={() => setShowImageApiKey((prev) => !prev)}
                        aria-label={showImageApiKey ? '隐藏 API Key' : '显示 API Key'}
                        className="apple-focus-ring absolute right-2 rounded-lg p-1 text-[var(--label-tertiary)] hover:text-[var(--label-primary)]"
                      >
                        {showImageApiKey ? (
                          <EyeOff className="h-4 w-4" />
                        ) : (
                          <Eye className="h-4 w-4" />
                        )}
                      </button>
                    </div>
                  </label>

                  <label className="block space-y-1.5">
                    <span className="block text-[0.75rem] font-medium text-[var(--label-secondary)]">
                      模型名称
                    </span>
                    <input
                      type="text"
                      value={draftImageGen.model}
                      onChange={(e) =>
                        setDraftImageGen((prev) =>
                          prev ? { ...prev, model: e.target.value } : prev,
                        )
                      }
                      placeholder="gpt-image-1"
                      className="apple-input bg-[var(--bg-surface)] px-3 py-2 font-mono text-[0.8125rem]"
                    />
                  </label>

                  <label className="block space-y-1.5">
                    <span className="block text-[0.75rem] font-medium text-[var(--label-secondary)]">
                      默认尺寸
                    </span>
                    <input
                      type="text"
                      value={draftImageGen.default_size}
                      onChange={(e) =>
                        setDraftImageGen((prev) =>
                          prev
                            ? { ...prev, default_size: e.target.value }
                            : prev,
                        )
                      }
                      placeholder="1024x1024"
                      className="apple-input bg-[var(--bg-surface)] px-3 py-2 font-mono text-[0.8125rem]"
                    />
                  </label>

                  <label className="block space-y-1.5">
                    <span className="block text-[0.75rem] font-medium text-[var(--label-secondary)]">
                      请求超时（秒，10-600）
                    </span>
                    <input
                      type="number"
                      min={10}
                      max={600}
                      value={draftImageGen.timeout_seconds}
                      onChange={(e) =>
                        setDraftImageGen((prev) =>
                          prev
                            ? {
                                ...prev,
                                timeout_seconds: Number(e.target.value) || 120,
                              }
                            : prev,
                        )
                      }
                      className="apple-input bg-[var(--bg-surface)] px-3 py-2 font-mono text-[0.8125rem]"
                    />
                  </label>
                </div>

                <div className="rounded-lg border border-[var(--separator)] bg-[var(--bg-surface)] px-3 py-2.5 text-[0.75rem] text-[var(--label-tertiary)]">
                  生成的图片将自动保存到当前会话工作区的{' '}
                  <code className="font-mono text-[var(--label-primary)]">
                    generated_images/
                  </code>{' '}
                  目录，同时通过 Telegram 发送给用户并将原图返回给模型查看。
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  )
}
