import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  Check,
  Eye,
  EyeOff,
  RotateCcw,
  Save,
  Settings2,
} from 'lucide-react'

import { fetchBotConfig, restartBot, updateBotConfig } from '../api'
import type { BotTelegramConfigResponse } from '../api'

interface BotConfigCardProps {
  onBotRestarted?: () => void
}

export function BotConfigCard({ onBotRestarted }: BotConfigCardProps) {
  const [config, setConfig] = useState<BotTelegramConfigResponse | null>(null)
  const [loading, setLoading] = useState<boolean>(true)
  const [saving, setSaving] = useState<boolean>(false)
  const [restarting, setRestarting] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const [tokenInput, setTokenInput] = useState<string>('')
  const [showToken, setShowToken] = useState<boolean>(false)
  const [baseUrlInput, setBaseUrlInput] = useState<string>('')
  const [baseFileUrlInput, setBaseFileUrlInput] = useState<string>('')

  const abortRef = useRef<AbortController | null>(null)
  const noticeTimerRef = useRef<number | null>(null)

  const showNotice = useCallback((text: string) => {
    setNotice(text)
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current)
    }
    noticeTimerRef.current = window.setTimeout(() => {
      setNotice(null)
    }, 3500)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    abortRef.current = controller

    fetchBotConfig(controller.signal)
      .then((data) => {
        setConfig(data)
        setBaseUrlInput(data.base_url)
        setBaseFileUrlInput(data.base_file_url)
        setError(null)
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return
        }
        const message =
          err instanceof Error ? err.message : '无法加载 Telegram 连接配置'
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
  }, [])

  const handleRestoreDefaults = useCallback(() => {
    if (!config) return
    setBaseUrlInput(config.default_base_url)
    setBaseFileUrlInput(config.default_base_file_url)
    setError(null)
  }, [config])

  const handleSave = useCallback(
    async (withRestart: boolean) => {
      setSaving(true)
      if (withRestart) {
        setRestarting(true)
      }
      setError(null)
      setNotice(null)

      try {
        const updated = await updateBotConfig({
          token: tokenInput.trim() ? tokenInput.trim() : undefined,
          base_url: baseUrlInput.trim(),
          base_file_url: baseFileUrlInput.trim(),
          restart: withRestart,
        })
        setConfig(updated)
        setTokenInput('')
        setBaseUrlInput(updated.base_url)
        setBaseFileUrlInput(updated.base_file_url)

        if (withRestart) {
          showNotice('配置已保存并重启 Bot')
          onBotRestarted?.()
        } else {
          showNotice(
            updated.pending_restart
              ? '配置已保存（重启 Bot 后生效）'
              : '配置未变更',
          )
        }
      } catch (err) {
        const message =
          err instanceof Error ? err.message : '保存 Telegram 配置失败'
        setError(message)
        try {
          const latest = await fetchBotConfig()
          setConfig(latest)
          setBaseUrlInput(latest.base_url)
          setBaseFileUrlInput(latest.base_file_url)
        } catch {
          // ignore follow-up fetch error
        }
      } finally {
        setSaving(false)
        setRestarting(false)
      }
    },
    [baseFileUrlInput, baseUrlInput, onBotRestarted, showNotice, tokenInput],
  )

  const handleRestartOnly = useCallback(async () => {
    setRestarting(true)
    setError(null)
    setNotice(null)

    try {
      await restartBot()
      const latest = await fetchBotConfig()
      setConfig(latest)
      showNotice('Telegram Bot 已重启')
      onBotRestarted?.()
    } catch (err) {
      const message =
        err instanceof Error ? err.message : '重启 Telegram Bot 失败'
      setError(message)
    } finally {
      setRestarting(false)
    }
  }, [onBotRestarted, showNotice])

  const busy = saving || restarting

  return (
    <section className="apple-card overflow-hidden">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--separator)] px-5 py-3.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <Settings2 className="h-4 w-4 text-[var(--accent)]" />
          <h2 className="text-[0.875rem] font-semibold text-[var(--label-primary)]">
            Telegram 连接配置
          </h2>

          {config?.pending_restart && (
            <span className="rounded-full bg-[var(--status-orange-soft)] px-2.5 py-0.5 text-[0.75rem] font-medium text-[var(--status-orange)]">
              待重启生效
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
            onClick={handleRestoreDefaults}
            disabled={!config || loading || busy}
            className="apple-btn-secondary apple-focus-ring h-8 px-3 text-[0.75rem]"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>恢复默认地址</span>
          </button>

          <button
            type="button"
            onClick={() => void handleRestartOnly()}
            disabled={!config || loading || busy}
            className="apple-btn-secondary apple-focus-ring h-8 px-3 text-[0.75rem]"
          >
            <span>{restarting && !saving ? '重启中...' : '重启 Bot'}</span>
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="p-5">
        {error && (
          <div className="apple-inset mb-4 flex items-center gap-2 border-[var(--status-red)]/35 bg-[var(--status-red-soft)] px-3.5 py-2.5">
            <AlertCircle className="h-4 w-4 shrink-0 text-[var(--status-red)]" />
            <span className="break-words text-[0.8125rem] font-medium text-[var(--status-red)]">
              {error}
            </span>
          </div>
        )}

        {loading && !config ? (
          <div className="py-6 text-[0.8125rem] text-[var(--label-tertiary)]">
            正在加载连接配置...
          </div>
        ) : (
          <div className="space-y-4">
            {/* Bot Token */}
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <label
                  htmlFor="tg-config-token"
                  className="text-[0.8125rem] font-medium text-[var(--label-secondary)]"
                >
                  Bot Token
                </label>
                <span className="font-mono text-[0.75rem] text-[var(--label-tertiary)]">
                  {config?.token_configured
                    ? `当前：${config.token_masked}`
                    : '当前未配置有效 Token'}
                </span>
              </div>

              <div className="relative flex items-center">
                <input
                  id="tg-config-token"
                  type={showToken ? 'text' : 'password'}
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  disabled={busy}
                  autoComplete="new-password"
                  placeholder={
                    config?.token_masked
                      ? `留空保持当前 Token（${config.token_masked}）`
                      : '输入 Telegram Bot Token'
                  }
                  className="apple-input py-2 pl-3 pr-9 font-mono text-[0.8125rem] disabled:opacity-60"
                />
                <button
                  type="button"
                  onClick={() => setShowToken((prev) => !prev)}
                  aria-label={showToken ? '隐藏 Token' : '显示 Token'}
                  className="apple-focus-ring absolute right-2.5 rounded p-0.5 text-[var(--label-tertiary)] transition-colors hover:text-[var(--label-primary)]"
                >
                  {showToken ? (
                    <EyeOff className="h-3.5 w-3.5" />
                  ) : (
                    <Eye className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            </div>

            {/* Base URLs */}
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div>
                <label
                  htmlFor="tg-config-base-url"
                  className="mb-1.5 block text-[0.8125rem] font-medium text-[var(--label-secondary)]"
                >
                  API Base URL
                </label>
                <input
                  id="tg-config-base-url"
                  type="url"
                  value={baseUrlInput}
                  onChange={(e) => setBaseUrlInput(e.target.value)}
                  disabled={busy}
                  placeholder="https://api.telegram.org/bot"
                  className="apple-input px-3 py-2 font-mono text-[0.8125rem] disabled:opacity-60"
                />
              </div>

              <div>
                <label
                  htmlFor="tg-config-base-file-url"
                  className="mb-1.5 block text-[0.8125rem] font-medium text-[var(--label-secondary)]"
                >
                  File Base URL
                </label>
                <input
                  id="tg-config-base-file-url"
                  type="url"
                  value={baseFileUrlInput}
                  onChange={(e) => setBaseFileUrlInput(e.target.value)}
                  disabled={busy}
                  placeholder="https://api.telegram.org/file/bot"
                  className="apple-input px-3 py-2 font-mono text-[0.8125rem] disabled:opacity-60"
                />
              </div>
            </div>

            {/* Footer actions */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--separator)] pt-4">
              <span className="font-mono text-[0.75rem] text-[var(--label-tertiary)]">
                保存后将写入 data/config.json
              </span>

              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => void handleSave(false)}
                  disabled={busy}
                  className="apple-btn-secondary apple-focus-ring h-8 px-3.5 text-[0.8125rem]"
                >
                  <Save className="h-3.5 w-3.5" />
                  <span>{saving && !restarting ? '保存中...' : '仅保存配置'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => void handleSave(true)}
                  disabled={busy}
                  className="apple-btn-primary apple-focus-ring h-8 px-4 text-[0.8125rem]"
                >
                  {saving && restarting ? '保存并重启中...' : '保存并重启 Bot'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
