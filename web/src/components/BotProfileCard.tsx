import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  Bot,
  Check,
  Copy,
  ExternalLink,
  Pencil,
  RefreshCw,
} from 'lucide-react'

import { fetchBotProfile, updateBotProfile } from '../api'
import type { BotProfileResponse } from '../api'

let cachedProfile: BotProfileResponse | null = null
let cachedAvatarVersion = 0

interface BotProfileCardProps {
  reloadToken?: number
}

export function BotProfileCard({ reloadToken = 0 }: BotProfileCardProps) {
  const [profile, setProfile] = useState<BotProfileResponse | null>(
    cachedProfile,
  )
  const [loading, setLoading] = useState<boolean>(cachedProfile === null)
  const [refreshing, setRefreshing] = useState<boolean>(false)
  const [saving, setSaving] = useState<boolean>(false)
  const [editing, setEditing] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)
  const [saveMessage, setSaveMessage] = useState<string | null>(null)
  const [avatarVersion, setAvatarVersion] = useState<number>(cachedAvatarVersion)
  const [avatarFailed, setAvatarFailed] = useState<boolean>(false)
  const [copiedField, setCopiedField] = useState<'username' | 'id' | null>(null)

  const [nameInput, setNameInput] = useState<string>('')
  const [shortDescInput, setShortDescInput] = useState<string>('')
  const [descInput, setDescInput] = useState<string>('')

  const abortRef = useRef<AbortController | null>(null)
  const copyTimerRef = useRef<number | null>(null)
  const saveMsgTimerRef = useRef<number | null>(null)
  const lastReloadTokenRef = useRef<number>(reloadToken)

  const loadProfile = useCallback(async (forceRefresh = false) => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller

    try {
      const data = await fetchBotProfile(forceRefresh, controller.signal)
      cachedProfile = data
      setProfile(data)
      setError(null)
      setAvatarFailed(false)
      if (forceRefresh) {
        cachedAvatarVersion += 1
        setAvatarVersion(cachedAvatarVersion)
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return
      }
      const message =
        err instanceof Error ? err.message : '无法获取 Bot 个人资料'
      setError(message)
    } finally {
      if (abortRef.current === controller) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [])

  useEffect(() => {
    if (cachedProfile !== null) {
      return () => {
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current)
        }
        if (saveMsgTimerRef.current !== null) {
          window.clearTimeout(saveMsgTimerRef.current)
        }
      }
    }

    const controller = new AbortController()
    abortRef.current = controller

    fetchBotProfile(false, controller.signal)
      .then((data) => {
        cachedProfile = data
        setProfile(data)
        setError(null)
        setAvatarFailed(false)
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return
        }
        const message =
          err instanceof Error ? err.message : '无法获取 Bot 个人资料'
        setError(message)
      })
      .finally(() => {
        if (abortRef.current === controller) {
          setLoading(false)
        }
      })

    return () => {
      abortRef.current?.abort()
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      if (saveMsgTimerRef.current !== null) {
        window.clearTimeout(saveMsgTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    if (reloadToken <= 0 || reloadToken === lastReloadTokenRef.current) {
      return
    }
    lastReloadTokenRef.current = reloadToken

    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller

    fetchBotProfile(true, controller.signal)
      .then((data) => {
        cachedProfile = data
        cachedAvatarVersion += 1
        setProfile(data)
        setError(null)
        setAvatarFailed(false)
        setAvatarVersion(cachedAvatarVersion)
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return
        }
        const message =
          err instanceof Error ? err.message : '无法获取 Bot 个人资料'
        setError(message)
      })
      .finally(() => {
        if (abortRef.current === controller) {
          setLoading(false)
          setRefreshing(false)
        }
      })
  }, [reloadToken])

  const handleRefresh = useCallback(() => {
    setRefreshing(true)
    void loadProfile(true)
  }, [loadProfile])

  const handleCopy = useCallback(
    async (field: 'username' | 'id', value: string) => {
      try {
        await navigator.clipboard.writeText(value)
        setCopiedField(field)
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current)
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopiedField(null)
        }, 1500)
      } catch {
        // ignore clipboard permission issues
      }
    },
    [],
  )

  const enterEditMode = useCallback(() => {
    if (!profile) return
    setNameInput(profile.name ?? '')
    setShortDescInput(profile.short_description ?? '')
    setDescInput(profile.description ?? '')
    setError(null)
    setSaveMessage(null)
    setEditing(true)
  }, [profile])

  const cancelEditMode = useCallback(() => {
    setEditing(false)
    setError(null)
  }, [])

  const handleSave = useCallback(async () => {
    setSaving(true)
    setError(null)
    setSaveMessage(null)

    try {
      const updated = await updateBotProfile({
        name: nameInput,
        short_description: shortDescInput,
        description: descInput,
      })
      cachedProfile = updated
      setProfile(updated)
      setEditing(false)
      setSaveMessage('已同步到 Telegram')
      if (saveMsgTimerRef.current !== null) {
        window.clearTimeout(saveMsgTimerRef.current)
      }
      saveMsgTimerRef.current = window.setTimeout(() => {
        setSaveMessage(null)
      }, 3000)
    } catch (err) {
      const message =
        err instanceof Error ? err.message : '保存 Bot 资料失败'
      setError(message)
    } finally {
      setSaving(false)
    }
  }, [descInput, nameInput, shortDescInput])

  const showAvatar =
    Boolean(profile?.has_avatar && profile?.avatar_url) && !avatarFailed
  const avatarSrc = showAvatar
    ? `${profile?.avatar_url}?v=${avatarVersion}`
    : undefined

  return (
    <section className="apple-card overflow-hidden">
      {/* Header bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--separator)] px-5 py-3.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="text-[0.875rem] font-semibold text-[var(--label-primary)]">
            Bot 个人资料
          </h2>
          {profile && (
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[0.75rem] font-medium ${
                profile.running
                  ? 'bg-[var(--status-green-soft)] text-[var(--status-green)]'
                  : profile.initialized
                    ? 'bg-[var(--status-orange-soft)] text-[var(--status-orange)]'
                    : 'bg-[var(--bg-surface-secondary)] text-[var(--label-tertiary)]'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  profile.running
                    ? 'bg-[var(--status-green)]'
                    : profile.initialized
                      ? 'bg-[var(--status-orange)]'
                      : 'bg-[var(--label-tertiary)]'
                }`}
              />
              <span>
                {profile.running
                  ? '运行中'
                  : profile.initialized
                    ? '已初始化'
                    : '未初始化'}
              </span>
            </span>
          )}
          {saveMessage && (
            <span className="inline-flex items-center gap-1 rounded-full bg-[var(--status-green-soft)] px-2.5 py-0.5 text-[0.75rem] font-medium text-[var(--status-green)]">
              <Check className="h-3 w-3" />
              <span>{saveMessage}</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleRefresh}
            disabled={refreshing || saving}
            className="apple-btn-secondary apple-focus-ring h-8 px-3 text-[0.75rem]"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 text-[var(--accent)] ${
                refreshing ? 'animate-spin' : ''
              }`}
            />
            <span>刷新</span>
          </button>

          {!editing && (
            <button
              type="button"
              onClick={enterEditMode}
              disabled={!profile?.initialized || loading}
              className="apple-btn-secondary apple-focus-ring h-8 px-3 text-[0.75rem]"
            >
              <Pencil className="h-3.5 w-3.5 text-[var(--accent)]" />
              <span>编辑资料</span>
            </button>
          )}
        </div>
      </div>

      <div className="p-5">
        {error && (
          <div className="apple-inset mb-4 flex items-center justify-between gap-3 border-[var(--status-red)]/35 bg-[var(--status-red-soft)] px-3.5 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0 text-[var(--status-red)]" />
              <span className="truncate text-[0.8125rem] font-medium text-[var(--status-red)]">
                {error}
              </span>
            </div>
            <button
              type="button"
              onClick={handleRefresh}
              className="apple-btn-secondary apple-focus-ring h-7 shrink-0 px-2.5 text-[0.75rem]"
            >
              重试
            </button>
          </div>
        )}

        {loading && !profile ? (
          <div className="py-8 text-[0.8125rem] text-[var(--label-tertiary)]">
            正在读取 Telegram Bot 资料...
          </div>
        ) : !profile?.initialized ? (
          <div className="apple-inset px-4 py-6 text-[0.8125rem] text-[var(--label-secondary)]">
            Telegram Bot 尚未完成初始化，请检查配置中的 Bot Token 与网络连接。
          </div>
        ) : editing ? (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label
                    htmlFor="bot-profile-name"
                    className="text-[0.8125rem] font-medium text-[var(--label-secondary)]"
                  >
                    名称（Name）
                  </label>
                  <span className="font-mono text-[0.75rem] tabular-nums text-[var(--label-tertiary)]">
                    {nameInput.length}/64
                  </span>
                </div>
                <input
                  id="bot-profile-name"
                  type="text"
                  maxLength={64}
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                  placeholder="输入 Bot 显示名称"
                  className="apple-input px-3 py-2 text-[0.8125rem]"
                />
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label
                    htmlFor="bot-profile-short-desc"
                    className="text-[0.8125rem] font-medium text-[var(--label-secondary)]"
                  >
                    简短介绍（About）
                  </label>
                  <span className="font-mono text-[0.75rem] tabular-nums text-[var(--label-tertiary)]">
                    {shortDescInput.length}/120
                  </span>
                </div>
                <input
                  id="bot-profile-short-desc"
                  type="text"
                  maxLength={120}
                  value={shortDescInput}
                  onChange={(e) => setShortDescInput(e.target.value)}
                  placeholder="显示在 Bot 个人资料页的简短介绍"
                  className="apple-input px-3 py-2 text-[0.8125rem]"
                />
              </div>
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label
                  htmlFor="bot-profile-desc"
                  className="text-[0.8125rem] font-medium text-[var(--label-secondary)]"
                >
                  详细简介（Description）
                </label>
                <span className="font-mono text-[0.75rem] tabular-nums text-[var(--label-tertiary)]">
                  {descInput.length}/512
                </span>
              </div>
              <textarea
                id="bot-profile-desc"
                rows={4}
                maxLength={512}
                value={descInput}
                onChange={(e) => setDescInput(e.target.value)}
                placeholder="用户首次打开聊天（点击 Start 前）看到的详细说明"
                className="apple-input resize-y px-3 py-2 text-[0.8125rem] leading-relaxed"
              />
            </div>

            <div className="flex items-center justify-end gap-2.5 border-t border-[var(--separator)] pt-4">
              <button
                type="button"
                onClick={cancelEditMode}
                disabled={saving}
                className="apple-btn-secondary apple-focus-ring h-8 px-3.5 text-[0.8125rem]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleSave()}
                disabled={saving}
                className="apple-btn-primary apple-focus-ring h-8 px-4 text-[0.8125rem]"
              >
                {saving ? '保存中...' : '保存到 Telegram'}
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-5">
            {/* Identity row */}
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 items-center gap-4">
                <div className="flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-2xl border border-[var(--separator)] bg-[var(--bg-inset)] shadow-sm">
                  {avatarSrc ? (
                    <img
                      src={avatarSrc}
                      alt={profile.name ?? 'Bot 头像'}
                      onError={() => setAvatarFailed(true)}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <Bot className="h-6 w-6 text-[var(--accent)]" />
                  )}
                </div>

                <div className="min-w-0 space-y-1">
                  <div className="truncate text-base font-semibold tracking-tight text-[var(--label-primary)]">
                    {profile.name || profile.first_name || '未命名 Bot'}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 font-mono text-[0.75rem] text-[var(--label-secondary)]">
                    {profile.username ? (
                      <>
                        <span>@{profile.username}</span>
                        <button
                          type="button"
                          onClick={() =>
                            void handleCopy('username', `@${profile.username}`)
                          }
                          title="复制用户名"
                          className="apple-btn-secondary apple-focus-ring h-6 px-2 text-[0.6875rem]"
                        >
                          {copiedField === 'username' ? (
                            <Check className="h-2.5 w-2.5 text-[var(--status-green)]" />
                          ) : (
                            <Copy className="h-2.5 w-2.5" />
                          )}
                          <span>
                            {copiedField === 'username' ? '已复制' : '复制'}
                          </span>
                        </button>
                        <a
                          href={`https://t.me/${profile.username}`}
                          target="_blank"
                          rel="noreferrer"
                          className="apple-btn-secondary apple-focus-ring h-6 px-2 text-[0.6875rem]"
                        >
                          <ExternalLink className="h-2.5 w-2.5" />
                          <span>打开</span>
                        </a>
                      </>
                    ) : (
                      <span className="text-[var(--label-tertiary)]">
                        未绑定用户名
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {profile.id !== null && (
                <div className="apple-inset flex items-center gap-2 self-start px-3 py-1.5 font-mono text-[0.75rem] sm:self-center">
                  <span className="text-[var(--label-tertiary)]">ID</span>
                  <span className="tabular-nums text-[var(--label-primary)]">
                    {profile.id}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopy('id', String(profile.id))}
                    title="复制 Bot ID"
                    aria-label="复制 Bot ID"
                    className="apple-focus-ring ml-1 rounded p-0.5 text-[var(--label-tertiary)] transition-colors hover:text-[var(--label-primary)]"
                  >
                    {copiedField === 'id' ? (
                      <Check className="h-3.5 w-3.5 text-[var(--status-green)]" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                  </button>
                </div>
              )}
            </div>

            {/* Descriptions */}
            <div className="grid grid-cols-1 gap-4 border-t border-[var(--separator)] pt-4 md:grid-cols-2">
              <div className="apple-inset p-3.5">
                <div className="text-[0.75rem] font-medium text-[var(--label-tertiary)]">
                  简短介绍（About）
                </div>
                <div
                  className={`mt-1.5 whitespace-pre-wrap break-words text-[0.8125rem] leading-relaxed ${
                    profile.short_description
                      ? 'text-[var(--label-primary)]'
                      : 'text-[var(--label-tertiary)]'
                  }`}
                >
                  {profile.short_description || '未设置'}
                </div>
              </div>

              <div className="apple-inset p-3.5">
                <div className="text-[0.75rem] font-medium text-[var(--label-tertiary)]">
                  详细简介（Description）
                </div>
                <div
                  className={`mt-1.5 whitespace-pre-wrap break-words text-[0.8125rem] leading-relaxed ${
                    profile.description
                      ? 'text-[var(--label-primary)]'
                      : 'text-[var(--label-tertiary)]'
                  }`}
                >
                  {profile.description || '未设置'}
                </div>
              </div>
            </div>

            {/* Capabilities */}
            <div className="border-t border-[var(--separator)] pt-4">
              <div className="apple-inset flex items-center justify-between px-3.5 py-2.5 text-[0.8125rem]">
                <span className="font-medium text-[var(--label-secondary)]">
                  私聊话题模式
                </span>
                <span
                  className={`rounded-full px-2.5 py-0.5 text-[0.75rem] font-medium ${
                    profile.capabilities.has_topics_enabled
                      ? 'bg-[var(--status-green-soft)] text-[var(--status-green)]'
                      : 'bg-[var(--bg-surface-secondary)] text-[var(--label-tertiary)]'
                  }`}
                >
                  {profile.capabilities.has_topics_enabled ? '已开启' : '未开启'}
                </span>
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
