import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  ArrowDownToLine,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Pause,
  Play,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react'

import { clearLogs, fetchLogs } from '../api'
import type { LogEntry } from '../api'

type LevelFilter = 'ALL' | 'INFO' | 'WARNING' | 'ERROR'

const MAX_DISPLAY_LOGS = 500
const POLL_INTERVAL_MS = 1500

const LEVEL_FILTERS: { key: LevelFilter; label: string }[] = [
  { key: 'ALL', label: '全部' },
  { key: 'INFO', label: 'INFO' },
  { key: 'WARNING', label: 'WARNING' },
  { key: 'ERROR', label: 'ERROR' },
]

function levelBadgeClass(level: string): string {
  switch (level) {
    case 'ERROR':
    case 'CRITICAL':
      return 'bg-[var(--status-red-soft)] text-[var(--status-red)]'
    case 'WARNING':
      return 'bg-[var(--status-orange-soft)] text-[var(--status-orange)]'
    case 'DEBUG':
      return 'bg-[var(--bg-surface-secondary)] text-[var(--label-tertiary)]'
    default:
      return 'bg-[var(--status-blue-soft)] text-[var(--status-blue)]'
  }
}

export function LogsPanel() {
  const [items, setItems] = useState<LogEntry[]>([])
  const [counts, setCounts] = useState<Record<string, number>>({})
  const [totalBuffered, setTotalBuffered] = useState<number>(0)
  const [levelFilter, setLevelFilter] = useState<LevelFilter>('ALL')
  const [searchInput, setSearchInput] = useState<string>('')
  const [debouncedQuery, setDebouncedQuery] = useState<string>('')
  const [liveEnabled, setLiveEnabled] = useState<boolean>(true)
  const [autoScroll, setAutoScroll] = useState<boolean>(true)
  const [refreshNonce, setRefreshNonce] = useState<number>(0)

  const [loading, setLoading] = useState<boolean>(true)
  const [refreshing, setRefreshing] = useState<boolean>(false)
  const [clearing, setClearing] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)
  const [expandedSeqs, setExpandedSeqs] = useState<Record<number, boolean>>({})
  const [copiedSeq, setCopiedSeq] = useState<number | null>(null)

  const latestSeqRef = useRef<number>(0)
  const listContainerRef = useRef<HTMLDivElement | null>(null)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchInput.trim())
    }, 250)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()

    fetchLogs(
      {
        level: levelFilter,
        q: debouncedQuery,
        after_seq: 0,
        limit: 250,
      },
      controller.signal,
    )
      .then((data) => {
        if (cancelled) return
        setItems(data.items)
        setCounts(data.counts)
        setTotalBuffered(data.total_buffered)
        latestSeqRef.current = data.latest_seq
        setError(null)
      })
      .catch((err) => {
        if (cancelled) return
        if (err instanceof DOMException && err.name === 'AbortError') {
          return
        }
        const message =
          err instanceof Error ? err.message : '无法加载系统日志'
        setError(message)
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
          setRefreshing(false)
        }
      })

    let pollTimer: number | null = null
    if (liveEnabled) {
      pollTimer = window.setInterval(() => {
        fetchLogs({
          level: levelFilter,
          q: debouncedQuery,
          after_seq: latestSeqRef.current,
          limit: 200,
        })
          .then((data) => {
            if (cancelled) return
            setCounts(data.counts)
            setTotalBuffered(data.total_buffered)
            latestSeqRef.current = Math.max(
              latestSeqRef.current,
              data.latest_seq,
            )
            if (data.items.length > 0) {
              setItems((prev) => {
                const seen = new Set(prev.map((entry) => entry.seq))
                const next = [...prev]
                for (const entry of data.items) {
                  if (!seen.has(entry.seq)) {
                    next.push(entry)
                  }
                }
                return next.length > MAX_DISPLAY_LOGS
                  ? next.slice(next.length - MAX_DISPLAY_LOGS)
                  : next
              })
            }
            setError(null)
          })
          .catch((err) => {
            if (cancelled) return
            const message =
              err instanceof Error ? err.message : '增量获取日志失败'
            setError(message)
          })
      }, POLL_INTERVAL_MS)
    }

    return () => {
      cancelled = true
      controller.abort()
      if (pollTimer !== null) {
        window.clearInterval(pollTimer)
      }
    }
  }, [debouncedQuery, levelFilter, liveEnabled, refreshNonce])

  useEffect(() => {
    if (!autoScroll) return
    const container = listContainerRef.current
    if (!container) return
    container.scrollTop = container.scrollHeight
  }, [autoScroll, items.length])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
    }
  }, [])

  const handleManualRefresh = useCallback(() => {
    setRefreshing(true)
    setRefreshNonce((prev) => prev + 1)
  }, [])

  const handleClearLogs = useCallback(async () => {
    setClearing(true)
    setError(null)
    try {
      await clearLogs()
      setItems([])
      setCounts({})
      setTotalBuffered(0)
      setExpandedSeqs({})
    } catch (err) {
      const message =
        err instanceof Error ? err.message : '清空日志失败'
      setError(message)
    } finally {
      setClearing(false)
    }
  }, [])

  const handleToggleTraceback = useCallback((seq: number) => {
    setExpandedSeqs((prev) => ({
      ...prev,
      [seq]: !prev[seq],
    }))
  }, [])

  const handleCopyEntry = useCallback(async (entry: LogEntry) => {
    const raw = entry.traceback
      ? `${entry.timestamp} - ${entry.logger} - ${entry.level} - ${entry.message}\n${entry.traceback}`
      : `${entry.timestamp} - ${entry.logger} - ${entry.level} - ${entry.message}`
    try {
      await navigator.clipboard.writeText(raw)
      setCopiedSeq(entry.seq)
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedSeq(null)
      }, 1500)
    } catch {
      // 忽略剪贴板权限拒绝
    }
  }, [])

  const levelBadgeCount = useMemo(() => {
    return {
      ALL: totalBuffered,
      INFO: counts.INFO ?? 0,
      WARNING: counts.WARNING ?? 0,
      ERROR: (counts.ERROR ?? 0) + (counts.CRITICAL ?? 0),
    }
  }, [counts, totalBuffered])

  return (
    <section className="apple-card flex min-h-[36rem] flex-col overflow-hidden lg:h-[calc(100vh-8.5rem)]">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--separator)] px-4 py-3">
        <div className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-[var(--separator)] bg-[var(--bg-surface-secondary)] p-1">
          {LEVEL_FILTERS.map((filterItem) => {
            const active = levelFilter === filterItem.key
            const badgeCount = levelBadgeCount[filterItem.key]
            return (
              <button
                key={filterItem.key}
                type="button"
                onClick={() => setLevelFilter(filterItem.key)}
                className={`apple-focus-ring flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[0.75rem] transition-all ${
                  active
                    ? 'bg-[var(--bg-surface)] font-semibold text-[var(--label-primary)] shadow-[var(--shadow-segment)]'
                    : 'font-medium text-[var(--label-secondary)] hover:text-[var(--label-primary)]'
                }`}
              >
                <span>{filterItem.label}</span>
                <span className="font-mono text-[0.6875rem] tabular-nums text-[var(--label-tertiary)]">
                  {badgeCount}
                </span>
              </button>
            )
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex items-center">
            <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--label-tertiary)]" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="过滤模块或关键词..."
              className="apple-input w-48 py-1.5 pl-8 pr-7 text-[0.75rem]"
            />
            {searchInput && (
              <button
                type="button"
                onClick={() => setSearchInput('')}
                aria-label="清空搜索"
                className="apple-focus-ring absolute right-2 rounded p-0.5 text-[var(--label-tertiary)] hover:text-[var(--label-primary)]"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => setLiveEnabled((prev) => !prev)}
            className={`apple-focus-ring inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[0.75rem] font-medium transition-colors ${
              liveEnabled
                ? 'bg-[var(--status-green-soft)] text-[var(--status-green)]'
                : 'border border-[var(--separator)] bg-[var(--bg-surface-secondary)] text-[var(--label-secondary)] hover:text-[var(--label-primary)]'
            }`}
          >
            {liveEnabled ? (
              <Pause className="h-3 w-3" />
            ) : (
              <Play className="h-3 w-3" />
            )}
            <span>{liveEnabled ? '实时追踪' : '已暂停'}</span>
          </button>

          <button
            type="button"
            onClick={() => setAutoScroll((prev) => !prev)}
            className={`apple-focus-ring inline-flex h-8 items-center gap-1 rounded-lg px-2.5 text-[0.75rem] font-medium transition-colors ${
              autoScroll
                ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                : 'border border-[var(--separator)] bg-[var(--bg-surface-secondary)] text-[var(--label-secondary)] hover:text-[var(--label-primary)]'
            }`}
          >
            <ArrowDownToLine className="h-3 w-3" />
            <span>自动滚底</span>
          </button>

          <button
            type="button"
            onClick={handleManualRefresh}
            disabled={refreshing}
            className="apple-btn-secondary apple-focus-ring h-8 px-2.5 text-[0.75rem]"
          >
            <RefreshCw
              className={`h-3 w-3 ${refreshing ? 'animate-spin text-[var(--accent)]' : ''}`}
            />
            <span>刷新</span>
          </button>

          <button
            type="button"
            onClick={() => void handleClearLogs()}
            disabled={clearing || totalBuffered === 0}
            className="apple-btn-destructive apple-focus-ring h-8 px-2.5 text-[0.75rem]"
          >
            <Trash2 className="h-3 w-3" />
            <span>清空</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 border-b border-[var(--separator)] bg-[var(--status-red-soft)] px-4 py-2">
          <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--status-red)]" />
          <span className="text-[0.75rem] font-medium text-[var(--status-red)]">
            {error}
          </span>
        </div>
      )}

      {/* Log stream viewport */}
      <div
        ref={listContainerRef}
        className="min-h-0 flex-1 overflow-y-auto bg-[var(--bg-inset)] font-mono text-[0.75rem]"
      >
        {loading ? (
          <div className="px-4 py-8 text-[var(--label-tertiary)]">
            正在加载运行日志...
          </div>
        ) : items.length === 0 ? (
          <div className="px-4 py-10 text-center text-[var(--label-tertiary)]">
            {debouncedQuery || levelFilter !== 'ALL'
              ? '当前筛选条件下暂无日志条目'
              : '暂无缓冲日志'}
          </div>
        ) : (
          <div className="divide-y divide-[var(--separator)]">
            {items.map((entry) => {
              const hasTraceback = Boolean(entry.traceback)
              const isExpanded = Boolean(expandedSeqs[entry.seq])
              const isCopied = copiedSeq === entry.seq
              return (
                <div
                  key={entry.seq}
                  className="group px-4 py-2.5 transition-colors hover:bg-[var(--bg-surface-hover)]"
                >
                  <div className="flex items-start gap-2.5">
                    <span className="shrink-0 text-[0.6875rem] tabular-nums text-[var(--label-tertiary)]">
                      {entry.timestamp}
                    </span>

                    <span
                      className={`shrink-0 rounded-md px-1.5 py-0.5 text-[0.625rem] font-semibold leading-none ${levelBadgeClass(
                        entry.level,
                      )}`}
                    >
                      {entry.level}
                    </span>

                    <span className="max-w-44 shrink-0 truncate text-[0.6875rem] text-[var(--label-secondary)]">
                      {entry.logger}
                    </span>

                    <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[var(--label-primary)]">
                      {entry.message}
                    </span>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {hasTraceback && (
                        <button
                          type="button"
                          onClick={() => handleToggleTraceback(entry.seq)}
                          className="apple-btn-secondary apple-focus-ring h-5 px-1.5 text-[0.625rem]"
                        >
                          {isExpanded ? (
                            <ChevronDown className="h-3 w-3" />
                          ) : (
                            <ChevronRight className="h-3 w-3" />
                          )}
                          <span>堆栈</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => void handleCopyEntry(entry)}
                        title="复制日志"
                        aria-label={`复制日志 ${entry.seq}`}
                        className="apple-focus-ring rounded-md p-1 text-[var(--label-tertiary)] opacity-0 transition-opacity hover:bg-[var(--bg-surface-secondary)] hover:text-[var(--label-primary)] group-hover:opacity-100 focus:opacity-100"
                      >
                        {isCopied ? (
                          <Check className="h-3 w-3 text-[var(--status-green)]" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                      </button>
                    </div>
                  </div>

                  {hasTraceback && isExpanded && entry.traceback && (
                    <pre className="mt-2 overflow-x-auto rounded-xl border border-[var(--separator)] bg-[var(--bg-surface)] p-3 text-[0.6875rem] leading-relaxed text-[var(--status-red)]">
                      {entry.traceback}
                    </pre>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Footer summary */}
      <div className="flex items-center justify-between border-t border-[var(--separator)] bg-[var(--bg-surface)] px-4 py-2 text-[0.75rem] text-[var(--label-tertiary)]">
        <span className="font-mono tabular-nums">
          显示 {items.length} 条 · 缓冲池 {totalBuffered} / 1000
        </span>
        <span>
          {liveEnabled ? '每 1.5 秒增量同步' : '已暂停自动更新'}
        </span>
      </div>
    </section>
  )
}
