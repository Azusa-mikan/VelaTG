import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  Ban,
  Check,
  Plus,
  RotateCcw,
  Save,
  Shield,
  ShieldCheck,
  X,
} from 'lucide-react'

import { fetchPermissionsConfig, updatePermissionsConfig } from '../api'
import type { KnownUserBrief, PermissionsConfigResponse } from '../api'

type PermissionListKey = 'admin' | 'whitelist' | 'blacklist'
type PermissionMode = 'whitelist' | 'blacklist'

interface ListColumnMeta {
  key: PermissionListKey
  title: string
  subtitle: string
  emptyText: string
}

const LIST_COLUMNS: ListColumnMeta[] = [
  {
    key: 'admin',
    title: '管理员',
    subtitle: '拥有最高控制权限的用户 ID',
    emptyText: '暂无管理员',
  },
  {
    key: 'whitelist',
    title: '白名单',
    subtitle: '白名单模式下允许交互的 ID',
    emptyText: '暂无白名单成员',
  },
  {
    key: 'blacklist',
    title: '黑名单',
    subtitle: '黑名单模式下屏蔽交互的 ID',
    emptyText: '暂无黑名单成员',
  },
]

function sameIdList(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function parseIdTokens(raw: string): { ids: number[]; error: string | null } {
  const tokens = raw
    .split(/[\s,，;；]+/)
    .map((item) => item.trim())
    .filter(Boolean)

  if (tokens.length === 0) {
    return { ids: [], error: '请输入至少一个整数 ID' }
  }

  const parsed: number[] = []
  for (const token of tokens) {
    if (!/^-?\d+$/.test(token)) {
      return { ids: [], error: `无效 ID：${token}` }
    }
    const num = Number(token)
    if (!Number.isSafeInteger(num) || num === 0) {
      return { ids: [], error: `ID 不能为 0 或超出安全范围：${token}` }
    }
    if (!parsed.includes(num)) {
      parsed.push(num)
    }
  }
  return { ids: parsed, error: null }
}

export function AccessControlPanel() {
  const [savedConfig, setSavedConfig] =
    useState<PermissionsConfigResponse | null>(null)
  const [mode, setMode] = useState<PermissionMode>('whitelist')
  const [lists, setLists] = useState<Record<PermissionListKey, number[]>>({
    admin: [],
    whitelist: [],
    blacklist: [],
  })
  const [inputs, setInputs] = useState<Record<PermissionListKey, string>>({
    admin: '',
    whitelist: '',
    blacklist: '',
  })
  const [inputErrors, setInputErrors] = useState<
    Record<PermissionListKey, string | null>
  >({
    admin: null,
    whitelist: null,
    blacklist: null,
  })

  const [loading, setLoading] = useState<boolean>(true)
  const [saving, setSaving] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const abortRef = useRef<AbortController | null>(null)
  const noticeTimerRef = useRef<number | null>(null)

  const applyServerConfig = useCallback((data: PermissionsConfigResponse) => {
    setSavedConfig(data)
    setMode(data.mode)
    setLists({
      admin: [...data.admin],
      whitelist: [...data.whitelist],
      blacklist: [...data.blacklist],
    })
  }, [])

  const showNotice = useCallback((text: string) => {
    setNotice(text)
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current)
    }
    noticeTimerRef.current = window.setTimeout(() => {
      setNotice(null)
    }, 3000)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    abortRef.current = controller

    fetchPermissionsConfig(controller.signal)
      .then((data) => {
        applyServerConfig(data)
        setError(null)
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return
        }
        const message =
          err instanceof Error ? err.message : '无法加载访问控制配置'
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
  }, [applyServerConfig])

  const hasUnsavedChanges = useMemo(() => {
    if (!savedConfig) return false
    return (
      mode !== savedConfig.mode ||
      !sameIdList(lists.admin, savedConfig.admin) ||
      !sameIdList(lists.whitelist, savedConfig.whitelist) ||
      !sameIdList(lists.blacklist, savedConfig.blacklist)
    )
  }, [lists, mode, savedConfig])

  const knownUserEntries = useMemo(() => {
    const known: Record<string, KnownUserBrief> = savedConfig?.known_users ?? {}
    return Object.entries(known)
      .map(([idStr, brief]) => ({
        id: Number(idStr),
        brief,
      }))
      .filter((entry) => Number.isSafeInteger(entry.id) && entry.id !== 0)
      .sort((a, b) => a.id - b.id)
  }, [savedConfig])

  const handleAddIds = useCallback(
    (key: PermissionListKey) => {
      const { ids, error: parseErr } = parseIdTokens(inputs[key])
      if (parseErr) {
        setInputErrors((prev) => ({ ...prev, [key]: parseErr }))
        return
      }

      setLists((prev) => {
        const next = [...prev[key]]
        for (const id of ids) {
          if (!next.includes(id)) {
            next.push(id)
          }
        }
        return { ...prev, [key]: next }
      })
      setInputs((prev) => ({ ...prev, [key]: '' }))
      setInputErrors((prev) => ({ ...prev, [key]: null }))
    },
    [inputs],
  )

  const handleQuickSelectUser = useCallback(
    (key: PermissionListKey, value: string) => {
      if (!value) return
      const uid = Number(value)
      if (!Number.isSafeInteger(uid) || uid === 0) return

      setLists((prev) => {
        if (prev[key].includes(uid)) return prev
        return { ...prev, [key]: [...prev[key], uid] }
      })
      setInputErrors((prev) => ({ ...prev, [key]: null }))
    },
    [],
  )

  const handleRemoveId = useCallback((key: PermissionListKey, uid: number) => {
    setLists((prev) => ({
      ...prev,
      [key]: prev[key].filter((item) => item !== uid),
    }))
  }, [])

  const handleReset = useCallback(() => {
    if (!savedConfig) return
    applyServerConfig(savedConfig)
    setInputErrors({ admin: null, whitelist: null, blacklist: null })
    setError(null)
  }, [applyServerConfig, savedConfig])

  const handleSave = useCallback(async () => {
    setSaving(true)
    setError(null)
    setNotice(null)

    try {
      const updated = await updatePermissionsConfig({
        mode,
        admin: lists.admin,
        whitelist: lists.whitelist,
        blacklist: lists.blacklist,
      })
      applyServerConfig(updated)
      showNotice('已保存并生效')
    } catch (err) {
      const message =
        err instanceof Error ? err.message : '保存访问控制配置失败'
      setError(message)
    } finally {
      setSaving(false)
    }
  }, [applyServerConfig, lists, mode, showNotice])

  const knownUsersMap = savedConfig?.known_users ?? {}

  return (
    <div className="space-y-5">
      {/* Access mode card */}
      <section className="apple-card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--separator)] px-5 py-3.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <Shield className="h-4 w-4 text-[var(--accent)]" />
            <h2 className="text-[0.875rem] font-semibold text-[var(--label-primary)]">
              访问控制
            </h2>

            {hasUnsavedChanges && (
              <span className="rounded-full bg-[var(--status-orange-soft)] px-2.5 py-0.5 text-[0.75rem] font-medium text-[var(--status-orange)]">
                未保存
              </span>
            )}

            {notice && (
              <span className="inline-flex items-center gap-1 rounded-full bg-[var(--status-green-soft)] px-2.5 py-0.5 text-[0.75rem] font-medium text-[var(--status-green)]">
                <Check className="h-3 w-3" />
                <span>{notice}</span>
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleReset}
              disabled={!hasUnsavedChanges || saving || loading}
              className="apple-btn-secondary apple-focus-ring h-8 px-3 text-[0.75rem]"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>重置</span>
            </button>

            <button
              type="button"
              onClick={() => void handleSave()}
              disabled={!savedConfig || saving || loading}
              className="apple-btn-primary apple-focus-ring h-8 px-3.5 text-[0.75rem]"
            >
              <Save className="h-3.5 w-3.5" />
              <span>{saving ? '保存中...' : '保存并生效'}</span>
            </button>
          </div>
        </div>

        <div className="p-5">
          {error && (
            <div className="apple-inset mb-4 flex items-center gap-2 border-[var(--status-red)]/35 bg-[var(--status-red-soft)] px-3.5 py-2.5">
              <AlertCircle className="h-4 w-4 shrink-0 text-[var(--status-red)]" />
              <span className="break-words text-[0.8125rem] font-medium text-[var(--status-red)]">
                {error}
              </span>
            </div>
          )}

          {loading && !savedConfig ? (
            <div className="py-4 text-[0.8125rem] text-[var(--label-tertiary)]">
              正在加载访问控制配置...
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <button
                type="button"
                onClick={() => setMode('whitelist')}
                className={`apple-focus-ring flex items-start gap-3 rounded-xl border p-4 text-left transition-all ${
                  mode === 'whitelist'
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                    : 'border-[var(--separator)] bg-[var(--bg-inset)] hover:border-[var(--separator-strong)]'
                }`}
              >
                <ShieldCheck
                  className={`mt-0.5 h-4 w-4 shrink-0 ${
                    mode === 'whitelist'
                      ? 'text-[var(--accent)]'
                      : 'text-[var(--label-tertiary)]'
                  }`}
                />
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-[0.8125rem] font-semibold text-[var(--label-primary)]">
                      白名单模式
                    </span>
                    <span className="font-mono text-[0.75rem] text-[var(--label-tertiary)]">
                      whitelist
                    </span>
                  </div>
                  <p className="mt-1 text-[0.8125rem] leading-relaxed text-[var(--label-secondary)]">
                    仅允许白名单与管理员列表中的用户或群组使用 Bot。
                  </p>
                </div>
              </button>

              <button
                type="button"
                onClick={() => setMode('blacklist')}
                className={`apple-focus-ring flex items-start gap-3 rounded-xl border p-4 text-left transition-all ${
                  mode === 'blacklist'
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                    : 'border-[var(--separator)] bg-[var(--bg-inset)] hover:border-[var(--separator-strong)]'
                }`}
              >
                <Ban
                  className={`mt-0.5 h-4 w-4 shrink-0 ${
                    mode === 'blacklist'
                      ? 'text-[var(--accent)]'
                      : 'text-[var(--label-tertiary)]'
                  }`}
                />
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-[0.8125rem] font-semibold text-[var(--label-primary)]">
                      黑名单模式
                    </span>
                    <span className="font-mono text-[0.75rem] text-[var(--label-tertiary)]">
                      blacklist
                    </span>
                  </div>
                  <p className="mt-1 text-[0.8125rem] leading-relaxed text-[var(--label-secondary)]">
                    默认放行所有会话，仅拒绝黑名单列表中的用户或群组。
                  </p>
                </div>
              </button>
            </div>
          )}
        </div>
      </section>

      {/* Three permission list cards */}
      {!loading && savedConfig && (
        <section className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {LIST_COLUMNS.map((col) => {
            const items = lists[col.key]
            const isModeActive =
              (col.key === 'whitelist' && mode === 'whitelist') ||
              (col.key === 'blacklist' && mode === 'blacklist')
            const availableQuickUsers = knownUserEntries.filter(
              (entry) => !items.includes(entry.id),
            )
            const fieldError = inputErrors[col.key]

            return (
              <div
                key={col.key}
                className="apple-card flex flex-col overflow-hidden"
              >
                <div className="flex items-center justify-between gap-2 border-b border-[var(--separator)] px-4 py-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-[0.875rem] font-semibold text-[var(--label-primary)]">
                        {col.title}
                      </span>
                      <span className="rounded-full bg-[var(--bg-surface-secondary)] px-2 py-0.5 font-mono text-[0.6875rem] tabular-nums text-[var(--label-secondary)]">
                        {items.length}
                      </span>
                      {isModeActive && (
                        <span className="rounded-full bg-[var(--status-green-soft)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--status-green)]">
                          当前生效
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 truncate text-[0.75rem] text-[var(--label-tertiary)]">
                      {col.subtitle}
                    </p>
                  </div>
                </div>

                {/* Add ID controls */}
                <div className="space-y-2 border-b border-[var(--separator)] p-3">
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={inputs[col.key]}
                      onChange={(e) => {
                        const value = e.target.value
                        setInputs((prev) => ({ ...prev, [col.key]: value }))
                        if (fieldError) {
                          setInputErrors((prev) => ({
                            ...prev,
                            [col.key]: null,
                          }))
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          handleAddIds(col.key)
                        }
                      }}
                      placeholder="输入 ID（支持逗号/空格分隔）"
                      className="apple-input min-w-0 flex-1 px-2.5 py-1.5 font-mono text-[0.8125rem]"
                    />
                    <button
                      type="button"
                      onClick={() => handleAddIds(col.key)}
                      className="apple-btn-secondary apple-focus-ring h-8 shrink-0 px-2.5 text-[0.75rem]"
                    >
                      <Plus className="h-3.5 w-3.5 text-[var(--accent)]" />
                      <span>添加</span>
                    </button>
                  </div>

                  {fieldError && (
                    <div className="text-[0.75rem] font-medium text-[var(--status-red)]">
                      {fieldError}
                    </div>
                  )}

                  {availableQuickUsers.length > 0 && (
                    <select
                      value=""
                      onChange={(e) =>
                        handleQuickSelectUser(col.key, e.target.value)
                      }
                      aria-label={`从已有用户添加到${col.title}`}
                      className="apple-input px-2.5 py-1.5 text-[0.75rem] text-[var(--label-secondary)]"
                    >
                      <option value="">从已知用户中快速添加...</option>
                      {availableQuickUsers.map((entry) => (
                        <option key={entry.id} value={entry.id}>
                          {entry.brief.full_name}
                          {entry.brief.username
                            ? ` (@${entry.brief.username})`
                            : ''}{' '}
                          [{entry.id}]
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                {/* Member list */}
                <div className="min-h-[14rem] flex-1 overflow-y-auto p-2.5">
                  {items.length === 0 ? (
                    <div className="flex h-full min-h-[12rem] items-center justify-center text-[0.8125rem] text-[var(--label-tertiary)]">
                      {col.emptyText}
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {items.map((uid) => {
                        const brief = knownUsersMap[String(uid)]
                        return (
                          <div
                            key={uid}
                            className="apple-inset flex items-center justify-between gap-2 px-3 py-2 transition-colors hover:border-[var(--separator-strong)]"
                          >
                            <div className="min-w-0">
                              <div className="truncate font-mono text-[0.8125rem] font-medium text-[var(--label-primary)]">
                                {uid}
                              </div>
                              {brief && (
                                <div className="truncate text-[0.75rem] text-[var(--label-secondary)]">
                                  {brief.full_name}
                                  {brief.username ? ` · @${brief.username}` : ''}
                                </div>
                              )}
                            </div>

                            <button
                              type="button"
                              onClick={() => handleRemoveId(col.key, uid)}
                              title="移除"
                              aria-label={`移除 ${uid}`}
                              className="apple-focus-ring shrink-0 rounded-md p-1 text-[var(--label-tertiary)] transition-colors hover:bg-[var(--status-red-soft)] hover:text-[var(--status-red)]"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              </div>
            )
          })}
        </section>
      )}
    </div>
  )
}
