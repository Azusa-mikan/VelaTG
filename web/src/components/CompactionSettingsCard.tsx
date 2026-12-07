import { useCallback, useEffect, useState } from 'react'

import { fetchCompactionSettings, updateCompactionSettings } from '../api'
import type { CompactionSettings } from '../api'

export function CompactionSettingsCard() {
  const [serverData, setServerData] = useState<CompactionSettings | null>(null)
  const [draft, setDraft] = useState<CompactionSettings | null>(null)
  const [loading, setLoading] = useState<boolean>(true)
  const [saving, setSaving] = useState<boolean>(false)
  const [notice, setNotice] = useState<{
    kind: 'ok' | 'err'
    text: string
  } | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    fetchCompactionSettings(controller.signal)
      .then((data) => {
        setServerData(data)
        setDraft({ ...data })
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return
        }
        const message =
          err instanceof Error ? err.message : '无法加载上下文压缩设置'
        setNotice({ kind: 'err', text: message })
      })
      .finally(() => {
        setLoading(false)
      })
    return () => controller.abort()
  }, [])

  const savePayload = useCallback(
    async (nextPayload: CompactionSettings, okText: string) => {
      if (saving) return
      const sanitized: CompactionSettings = {
        enabled: nextPayload.enabled,
        threshold_percent: Math.min(
          95,
          Math.max(50, Math.round(nextPayload.threshold_percent || 80)),
        ),
        keep_recent_turns: Math.min(
          30,
          Math.max(1, Math.round(nextPayload.keep_recent_turns || 6)),
        ),
      }
      setSaving(true)
      setNotice(null)
      try {
        const updated = await updateCompactionSettings(sanitized)
        setServerData(updated)
        setDraft({ ...updated })
        setNotice({ kind: 'ok', text: okText })
      } catch (err) {
        const message =
          err instanceof Error ? err.message : '保存上下文压缩设置失败'
        setNotice({ kind: 'err', text: message })
      } finally {
        setSaving(false)
      }
    },
    [saving],
  )

  const isDirty = Boolean(
    draft &&
      serverData &&
      (draft.threshold_percent !== serverData.threshold_percent ||
        draft.keep_recent_turns !== serverData.keep_recent_turns),
  )

  return (
    <div className="apple-inset space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="text-[0.8125rem] font-medium text-[var(--label-primary)]">
            上下文自动压缩（全局共用 · 私聊 / 群聊）
          </div>
          <div className="mt-0.5 text-[0.75rem] text-[var(--label-secondary)]">
            发请求前检测最近输入 Token 占比，超阈值时同步折叠早期历史并保留最近轮次；聊天中也可随时用 /compact 手动压缩
          </div>
        </div>

        {draft ? (
          <button
            type="button"
            role="switch"
            aria-checked={draft.enabled}
            aria-label="切换上下文自动压缩"
            disabled={saving}
            onClick={() => {
              const next = { ...draft, enabled: !draft.enabled }
              setDraft(next)
              void savePayload(
                next,
                next.enabled ? '已开启上下文自动压缩' : '已关闭上下文自动压缩',
              )
            }}
            className={`apple-focus-ring relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border border-transparent p-0.5 transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
              draft.enabled
                ? 'bg-[var(--status-green)]'
                : 'bg-[var(--bg-surface-secondary)]'
            }`}
          >
            <span
              className={`pointer-events-none block h-5 w-5 rounded-full bg-[var(--accent-contrast)] shadow-sm transition-transform ${
                draft.enabled ? 'translate-x-5' : 'translate-x-0'
              }`}
            />
          </button>
        ) : (
          <span className="text-[0.75rem] text-[var(--label-tertiary)]">
            {loading ? '加载中...' : '未加载'}
          </span>
        )}
      </div>

      {draft && (
        <div className="flex flex-wrap items-end justify-between gap-3 border-t border-[var(--separator)] pt-3">
          <div className="flex flex-wrap items-center gap-4">
            <label className="flex items-center gap-2">
              <span className="text-[0.75rem] text-[var(--label-secondary)]">
                触发阈值（%）
              </span>
              <input
                type="number"
                min={50}
                max={95}
                value={draft.threshold_percent}
                onChange={(e) => {
                  const val = Number(e.target.value)
                  setDraft((prev) =>
                    prev
                      ? {
                          ...prev,
                          threshold_percent: Number.isFinite(val) ? val : 80,
                        }
                      : prev,
                  )
                }}
                className="apple-input w-20 bg-[var(--bg-surface)] px-2.5 py-1 font-mono text-[0.8125rem]"
              />
            </label>

            <label className="flex items-center gap-2">
              <span className="text-[0.75rem] text-[var(--label-secondary)]">
                保留最近轮数
              </span>
              <input
                type="number"
                min={1}
                max={30}
                value={draft.keep_recent_turns}
                onChange={(e) => {
                  const val = Number(e.target.value)
                  setDraft((prev) =>
                    prev
                      ? {
                          ...prev,
                          keep_recent_turns: Number.isFinite(val) ? val : 6,
                        }
                      : prev,
                  )
                }}
                className="apple-input w-20 bg-[var(--bg-surface)] px-2.5 py-1 font-mono text-[0.8125rem]"
              />
            </label>
          </div>

          <button
            type="button"
            disabled={!isDirty || saving}
            onClick={() => void savePayload(draft, '已更新上下文压缩参数')}
            className="apple-btn-secondary apple-focus-ring h-8 px-3 text-[0.75rem]"
          >
            保存参数
          </button>
        </div>
      )}

      {notice && (
        <div
          className={`rounded-lg px-3 py-1.5 text-[0.75rem] ${
            notice.kind === 'err'
              ? 'bg-[var(--status-red-soft)] text-[var(--status-red)]'
              : 'bg-[var(--status-green-soft)] text-[var(--status-green)]'
          }`}
        >
          {notice.text}
        </div>
      )}
    </div>
  )
}
