import { useCallback, useEffect, useRef, useState } from 'react'
import type { ComponentType, MouseEvent } from 'react'
import {
  Activity,
  AlertCircle,
  Bot,
  Cpu,
  LayoutGrid,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  ScrollText,
  SlidersHorizontal,
  UserCog,
  Users,
  Wrench,
} from 'lucide-react'

import { fetchOverview } from './api'
import type { OverviewResponse, RuntimeEvent } from './api'
import { AccessControlPanel } from './components/AccessControlPanel'
import { BotConfigCard } from './components/BotConfigCard'
import { BotProfileCard } from './components/BotProfileCard'
import { GroupChatPanel } from './components/GroupChatPanel'
import { LogsPanel } from './components/LogsPanel'
import { ModelsPanel } from './components/ModelsPanel'
import { PersonasPanel } from './components/PersonasPanel'
import { PrivateChatPanel } from './components/PrivateChatPanel'
import { ToolsPanel } from './components/ToolsPanel'
import { getNavPath, useAppRoute } from './router'
import type { ManageTabKey, NavKey, PersonaTabKey } from './router'

interface NavItem {
  key: NavKey
  label: string
  icon: ComponentType<{ className?: string }>
}

const NAV_ITEMS: NavItem[] = [
  { key: 'overview', label: '概览', icon: LayoutGrid },
  { key: 'manage', label: '管理', icon: SlidersHorizontal },
  { key: 'models', label: '模型', icon: Cpu },
  { key: 'personas', label: '人设', icon: UserCog },
  { key: 'tools', label: '工具', icon: Wrench },
  { key: 'logs', label: '日志', icon: ScrollText },
]

interface ManageTabItem {
  key: ManageTabKey
  label: string
}

const MANAGE_TABS: ManageTabItem[] = [
  { key: 'overview', label: '概览' },
  { key: 'private', label: '私聊' },
  { key: 'group', label: '群聊' },
  { key: 'access', label: '访问' },
]

interface PersonaTabItem {
  key: PersonaTabKey
  label: string
}

const PERSONA_TABS: PersonaTabItem[] = [
  { key: 'agent', label: 'Agent' },
  { key: 'chat', label: 'Chat' },
]

const POLL_INTERVAL_MS = 5000

function formatUptime(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds))
  const hours = Math.floor(safe / 3600)
  const minutes = Math.floor((safe % 3600) / 60)
  const seconds = safe % 60
  return [hours, minutes, seconds]
    .map((unit) => String(unit).padStart(2, '0'))
    .join(':')
}

function formatClock(date: Date): string {
  return date.toTimeString().slice(0, 8)
}

function getLevelBadgeStyle(level: RuntimeEvent['level']): string {
  switch (level) {
    case 'READY':
      return 'bg-[var(--status-green-soft)] text-[var(--status-green)]'
    case 'WARN':
      return 'bg-[var(--status-orange-soft)] text-[var(--status-orange)]'
    case 'ERROR':
      return 'bg-[var(--status-red-soft)] text-[var(--status-red)]'
    case 'INFO':
    default:
      return 'bg-[var(--status-blue-soft)] text-[var(--status-blue)]'
  }
}

export function App() {
  const { nav: activeNav, manageTab, personaTab, navigate } = useAppRoute()
  const [overview, setOverview] = useState<OverviewResponse | null>(null)
  const [loading, setLoading] = useState<boolean>(true)
  const [refreshing, setRefreshing] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null)
  const [profileReloadToken, setProfileReloadToken] = useState<number>(0)
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(false)

  const activeRequestRef = useRef<AbortController | null>(null)

  const loadOverview = useCallback(async () => {
    activeRequestRef.current?.abort()
    const controller = new AbortController()
    activeRequestRef.current = controller

    try {
      const data = await fetchOverview(controller.signal)
      setOverview(data)
      setError(null)
      setLastUpdated(new Date())
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return
      }
      const message =
        err instanceof Error ? err.message : 'Failed to reach /api/overview'
      setError(message)
    } finally {
      if (activeRequestRef.current === controller) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [])

  const handleManualRefresh = useCallback(() => {
    setRefreshing(true)
    void loadOverview()
  }, [loadOverview])

  useEffect(() => {
    const controller = new AbortController()
    activeRequestRef.current = controller

    fetchOverview(controller.signal)
      .then((data) => {
        setOverview(data)
        setError(null)
        setLastUpdated(new Date())
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return
        }
        const message =
          err instanceof Error ? err.message : 'Failed to reach /api/overview'
        setError(message)
      })
      .finally(() => {
        if (activeRequestRef.current === controller) {
          setLoading(false)
        }
      })

    const timer = window.setInterval(() => {
      void loadOverview()
    }, POLL_INTERVAL_MS)

    return () => {
      window.clearInterval(timer)
      activeRequestRef.current?.abort()
    }
  }, [loadOverview])

  const handleLinkClick = useCallback(
    (event: MouseEvent<HTMLAnchorElement>, path: string) => {
      if (
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        event.button !== 0
      ) {
        return
      }
      event.preventDefault()
      navigate(path)
    },
    [navigate],
  )

  const isConnected = overview !== null && error === null
  const bot = overview?.bot
  const model = overview?.model
  const permissions = overview?.permissions
  const stats = overview?.stats
  const events = overview?.events ?? []
  const activeNavLabel =
    NAV_ITEMS.find((item) => item.key === activeNav)?.label ?? activeNav
  const permissionModeLabel =
    permissions?.mode === 'whitelist'
      ? '白名单'
      : permissions?.mode === 'blacklist'
        ? '黑名单'
        : '--'

  return (
    <div className="flex min-h-screen bg-[var(--bg-canvas)] text-[var(--label-primary)]">
      {/* Left macOS Liquid Glass Sidebar */}
      <aside
        className={`apple-glass-sidebar hidden shrink-0 flex-col border-r border-[var(--separator)] transition-[width,opacity] duration-200 md:sticky md:top-0 md:flex md:h-screen ${
          sidebarCollapsed
            ? 'w-0 overflow-hidden border-r-0 opacity-0'
            : 'w-56 opacity-100'
        }`}
        aria-hidden={sidebarCollapsed}
      >
        <div className="flex h-13 shrink-0 items-center gap-2.5 border-b border-[var(--separator)] px-4">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)]">
            <Bot className="h-4 w-4" />
          </div>
          <div className="min-w-0 leading-tight">
            <div className="truncate text-[0.8125rem] font-semibold tracking-tight text-[var(--label-primary)]">
              agent-tg-bot
            </div>
            <div className="font-mono text-[0.6875rem] text-[var(--label-tertiary)]">
              v0.1.0
            </div>
          </div>
        </div>

        <nav className="flex-1 space-y-1 overflow-y-auto px-2.5 py-3" aria-label="Primary">
          {NAV_ITEMS.map(({ key, label, icon: Icon }) => {
            const isActive = activeNav === key
            const href = getNavPath(
              key,
              key === 'manage' && activeNav === 'manage' ? manageTab : 'overview',
              key === 'personas' && activeNav === 'personas' ? personaTab : 'agent',
            )
            return (
              <a
                key={key}
                href={href}
                onClick={(e) => handleLinkClick(e, href)}
                className={`apple-focus-ring flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-[0.8125rem] transition-colors ${
                  isActive
                    ? 'bg-[var(--accent-soft)] font-semibold text-[var(--accent)]'
                    : 'font-medium text-[var(--label-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--label-primary)]'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{label}</span>
              </a>
            )
          })}
        </nav>
      </aside>

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Floating Liquid Glass Toolbar */}
        <header className="apple-glass-toolbar sticky top-0 z-20 border-b border-[var(--separator)] px-4 sm:px-6">
          <div className="flex h-13 items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <button
                type="button"
                onClick={() => setSidebarCollapsed((prev) => !prev)}
                title={sidebarCollapsed ? '展开侧边栏' : '收起侧边栏'}
                aria-label={sidebarCollapsed ? '展开侧边栏' : '收起侧边栏'}
                className="apple-focus-ring hidden h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--label-secondary)] transition-colors hover:bg-[var(--bg-surface-hover)] hover:text-[var(--label-primary)] md:inline-flex"
              >
                {sidebarCollapsed ? (
                  <PanelLeftOpen className="h-4 w-4" />
                ) : (
                  <PanelLeftClose className="h-4 w-4" />
                )}
              </button>

              <h1 className="truncate text-[0.9375rem] font-semibold tracking-tight text-[var(--label-primary)]">
                {activeNavLabel}
              </h1>

              {bot?.username && (
                <span className="hidden truncate rounded-md bg-[var(--bg-surface-secondary)] px-2 py-0.5 font-mono text-[0.75rem] text-[var(--label-secondary)] sm:inline-block">
                  @{bot.username}
                </span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-2.5">
              {lastUpdated && (
                <span className="hidden font-mono text-[0.75rem] text-[var(--label-tertiary)] lg:inline">
                  同步于 {formatClock(lastUpdated)}
                </span>
              )}

              <div
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[0.75rem] font-medium ${
                  error
                    ? 'bg-[var(--status-red-soft)] text-[var(--status-red)]'
                    : isConnected
                      ? 'bg-[var(--status-green-soft)] text-[var(--status-green)]'
                      : 'bg-[var(--bg-surface-secondary)] text-[var(--label-tertiary)]'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    error
                      ? 'bg-[var(--status-red)]'
                      : isConnected
                        ? 'bg-[var(--status-green)]'
                        : 'bg-[var(--label-tertiary)]'
                  }`}
                />
                <span>
                  {error ? '离线' : isConnected ? '已连接' : '连接中'}
                </span>
              </div>

              <button
                type="button"
                onClick={handleManualRefresh}
                disabled={refreshing}
                aria-label="刷新概览状态"
                className="apple-btn-secondary apple-focus-ring h-8 px-2.5 text-[0.75rem]"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 text-[var(--accent)] ${
                    refreshing ? 'animate-spin' : ''
                  }`}
                />
                <span className="hidden sm:inline">刷新</span>
              </button>
            </div>
          </div>

          {/* Mobile Compact Navigation Strip */}
          <nav
            className="flex items-center gap-1 overflow-x-auto pb-2 md:hidden"
            aria-label="Mobile Primary"
          >
            {NAV_ITEMS.map(({ key, label, icon: Icon }) => {
              const isActive = activeNav === key
              const href = getNavPath(
                key,
                key === 'manage' && activeNav === 'manage' ? manageTab : 'overview',
                key === 'personas' && activeNav === 'personas' ? personaTab : 'agent',
              )
              return (
                <a
                  key={key}
                  href={href}
                  onClick={(e) => handleLinkClick(e, href)}
                  className={`apple-focus-ring inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[0.75rem] transition-colors ${
                    isActive
                      ? 'bg-[var(--accent-soft)] font-semibold text-[var(--accent)]'
                      : 'font-medium text-[var(--label-secondary)] hover:bg-[var(--bg-surface-hover)]'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{label}</span>
                </a>
              )
            })}
          </nav>
        </header>

        {/* Segmented Control Sub-navigation for Manage / Personas */}
        {activeNav === 'manage' && (
          <div className="border-b border-[var(--separator)] bg-[var(--bg-canvas)] px-4 py-2.5 sm:px-6">
            <div
              className="inline-flex items-center gap-1 rounded-xl border border-[var(--separator)] bg-[var(--bg-surface-secondary)] p-1"
              role="tablist"
              aria-label="管理子页面"
            >
              {MANAGE_TABS.map((tab) => {
                const isActive = manageTab === tab.key
                const href = getNavPath('manage', tab.key)
                return (
                  <a
                    key={tab.key}
                    href={href}
                    role="tab"
                    aria-selected={isActive}
                    onClick={(e) => handleLinkClick(e, href)}
                    className={`apple-focus-ring rounded-lg px-3.5 py-1 text-[0.8125rem] transition-all ${
                      isActive
                        ? 'bg-[var(--bg-surface)] font-semibold text-[var(--label-primary)] shadow-[var(--shadow-segment)]'
                        : 'font-medium text-[var(--label-secondary)] hover:text-[var(--label-primary)]'
                    }`}
                  >
                    {tab.label}
                  </a>
                )
              })}
            </div>
          </div>
        )}

        {activeNav === 'personas' && (
          <div className="border-b border-[var(--separator)] bg-[var(--bg-canvas)] px-4 py-2.5 sm:px-6">
            <div
              className="inline-flex items-center gap-1 rounded-xl border border-[var(--separator)] bg-[var(--bg-surface-secondary)] p-1"
              role="tablist"
              aria-label="人设模式"
            >
              {PERSONA_TABS.map((tab) => {
                const isActive = personaTab === tab.key
                const href = getNavPath('personas', 'overview', tab.key)
                return (
                  <a
                    key={tab.key}
                    href={href}
                    role="tab"
                    aria-selected={isActive}
                    onClick={(e) => handleLinkClick(e, href)}
                    className={`apple-focus-ring rounded-lg px-4 py-1 text-[0.8125rem] transition-all ${
                      isActive
                        ? 'bg-[var(--bg-surface)] font-semibold text-[var(--label-primary)] shadow-[var(--shadow-segment)]'
                        : 'font-medium text-[var(--label-secondary)] hover:text-[var(--label-primary)]'
                    }`}
                  >
                    {tab.label}
                  </a>
                )
              })}
            </div>
          </div>
        )}

        {/* Main Workspace */}
        <main className="flex-1 overflow-y-auto p-4 sm:p-6">
          <div className="mx-auto max-w-6xl space-y-5">
            {error && (
              <div className="apple-card flex flex-wrap items-center justify-between gap-3 border-[var(--status-red)]/35 bg-[var(--status-red-soft)] px-4 py-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <AlertCircle className="h-4 w-4 shrink-0 text-[var(--status-red)]" />
                  <span className="truncate text-[0.8125rem] font-medium text-[var(--status-red)]">
                    无法加载 /api/overview：{error}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={handleManualRefresh}
                  className="apple-btn-secondary apple-focus-ring h-7 px-3 text-[0.75rem]"
                >
                  重试
                </button>
              </div>
            )}

            {activeNav === 'overview' ? (
              <>
                {/* Telemetry Summary Cards */}
                <section className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  {/* Card 1: Bot Runtime */}
                  <div className="apple-card p-5">
                    <div className="flex items-center justify-between">
                      <span className="text-[0.8125rem] font-medium text-[var(--label-secondary)]">
                        Bot 运行状态
                      </span>
                      <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--bg-surface-secondary)] text-[var(--label-tertiary)]">
                        <Activity className="h-3.5 w-3.5" />
                      </div>
                    </div>
                    <div className="mt-3 flex items-baseline gap-2">
                      <span
                        className={`h-2 w-2 rounded-full ${
                          bot?.running
                            ? 'bg-[var(--status-green)]'
                            : 'bg-[var(--label-tertiary)]'
                        }`}
                      />
                      <span className="text-xl font-semibold tracking-tight text-[var(--label-primary)]">
                        {loading && !bot
                          ? '加载中'
                          : bot?.running
                            ? '运行中'
                            : '已停止'}
                      </span>
                      {bot?.username && (
                        <span className="truncate font-mono text-[0.75rem] text-[var(--label-tertiary)]">
                          @{bot.username}
                        </span>
                      )}
                    </div>
                    <div className="mt-4 flex items-center justify-between border-t border-[var(--separator)] pt-3 text-[0.75rem] text-[var(--label-tertiary)]">
                      <span>轮询：{bot?.polling ? '活跃' : '空闲'}</span>
                      <span className="font-mono tabular-nums text-[var(--label-secondary)]">
                        已运行 {formatUptime(bot?.uptime_seconds ?? 0)}
                      </span>
                    </div>
                  </div>

                  {/* Card 2: Active Model */}
                  <div className="apple-card p-5">
                    <div className="flex items-center justify-between">
                      <span className="text-[0.8125rem] font-medium text-[var(--label-secondary)]">
                        当前默认模型
                      </span>
                      <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--bg-surface-secondary)] text-[var(--label-tertiary)]">
                        <Cpu className="h-3.5 w-3.5" />
                      </div>
                    </div>
                    <div className="mt-3 flex items-baseline gap-2">
                      <span className="truncate font-mono text-lg font-semibold tracking-tight text-[var(--label-primary)]">
                        {model ? model.default_model : '--'}
                      </span>
                    </div>
                    <div className="mt-4 flex items-center justify-between border-t border-[var(--separator)] pt-3 text-[0.75rem] text-[var(--label-tertiary)]">
                      <span className="truncate font-mono">
                        {model ? model.default_provider : '--'}
                      </span>
                      <span className="shrink-0 tabular-nums text-[var(--label-secondary)]">
                        {model ? `${model.provider_count} 个提供商` : '--'}
                      </span>
                    </div>
                  </div>

                  {/* Card 3: Users & Sessions */}
                  <div className="apple-card p-5">
                    <div className="flex items-center justify-between">
                      <span className="text-[0.8125rem] font-medium text-[var(--label-secondary)]">
                        用户与会话
                      </span>
                      <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--bg-surface-secondary)] text-[var(--label-tertiary)]">
                        <Users className="h-3.5 w-3.5" />
                      </div>
                    </div>
                    <div className="mt-3 flex items-baseline gap-1.5">
                      <span className="font-mono text-xl font-semibold tabular-nums tracking-tight text-[var(--label-primary)]">
                        {stats ? stats.users_count : '--'}
                      </span>
                      <span className="text-[0.75rem] text-[var(--label-tertiary)]">
                        用户
                      </span>
                      <span className="px-1 text-[var(--label-tertiary)]">/</span>
                      <span className="font-mono text-xl font-semibold tabular-nums tracking-tight text-[var(--label-primary)]">
                        {stats ? stats.sessions_count : '--'}
                      </span>
                      <span className="text-[0.75rem] text-[var(--label-tertiary)]">
                        会话
                      </span>
                    </div>
                    <div className="mt-4 flex items-center justify-between border-t border-[var(--separator)] pt-3 text-[0.75rem] text-[var(--label-tertiary)]">
                      <span>权限：{permissionModeLabel}</span>
                      <span className="tabular-nums text-[var(--label-secondary)]">
                        {permissions
                          ? `${permissions.admin_count} 位管理员`
                          : '--'}
                      </span>
                    </div>
                  </div>
                </section>

                {/* Recent Events Card */}
                <section className="apple-card overflow-hidden">
                  <div className="flex items-center justify-between border-b border-[var(--separator)] px-5 py-3.5">
                    <div className="flex items-center gap-2">
                      <h2 className="text-[0.875rem] font-semibold text-[var(--label-primary)]">
                        最近事件
                      </h2>
                      <span className="rounded-full bg-[var(--bg-surface-secondary)] px-2 py-0.5 font-mono text-[0.6875rem] font-medium tabular-nums text-[var(--label-secondary)]">
                        {events.length}
                      </span>
                    </div>
                    <span className="text-[0.75rem] text-[var(--label-tertiary)]">
                      每 5 秒自动同步
                    </span>
                  </div>

                  {events.length === 0 ? (
                    <div className="px-5 py-8 text-center text-[0.8125rem] text-[var(--label-tertiary)]">
                      {loading ? '正在加载运行事件...' : '暂无运行事件记录'}
                    </div>
                  ) : (
                    <div className="divide-y divide-[var(--separator)]">
                      {events.map((event, idx) => (
                        <div
                          key={`${event.timestamp}-${event.source}-${idx}`}
                          className="flex flex-col gap-1.5 px-5 py-3 text-[0.8125rem] transition-colors hover:bg-[var(--bg-surface-hover)] sm:flex-row sm:items-center sm:gap-4"
                        >
                          <span className="shrink-0 font-mono text-[0.75rem] tabular-nums text-[var(--label-tertiary)]">
                            {event.timestamp}
                          </span>
                          <span
                            className={`inline-flex w-14 shrink-0 items-center justify-center rounded-md px-1.5 py-0.5 font-mono text-[0.6875rem] font-semibold ${getLevelBadgeStyle(
                              event.level,
                            )}`}
                          >
                            {event.level}
                          </span>
                          <span className="w-28 shrink-0 truncate font-mono text-[0.75rem] text-[var(--label-secondary)]">
                            {event.source}
                          </span>
                          <span className="min-w-0 break-words text-[var(--label-primary)]">
                            {event.message}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </>
            ) : activeNav === 'manage' ? (
              manageTab === 'overview' ? (
                <div className="space-y-5">
                  <BotProfileCard reloadToken={profileReloadToken} />
                  <BotConfigCard
                    onBotRestarted={() =>
                      setProfileReloadToken((prev) => prev + 1)
                    }
                  />
                </div>
              ) : manageTab === 'private' ? (
                <PrivateChatPanel />
              ) : manageTab === 'group' ? (
                <GroupChatPanel />
              ) : (
                <AccessControlPanel />
              )
            ) : activeNav === 'models' ? (
              <ModelsPanel />
            ) : activeNav === 'personas' ? (
              <PersonasPanel mode={personaTab} />
            ) : activeNav === 'logs' ? (
              <LogsPanel />
            ) : activeNav === 'tools' ? (
              <ToolsPanel />
            ) : (
              <section className="apple-card p-6">
                <div className="flex items-center justify-between border-b border-[var(--separator)] pb-4">
                  <div>
                    <h2 className="text-[0.9375rem] font-semibold text-[var(--label-primary)]">
                      {activeNavLabel}
                    </h2>
                    <p className="mt-1 text-[0.8125rem] text-[var(--label-secondary)]">
                      模块骨架已就绪，等待接入 FastAPI{' '}
                      <code className="rounded bg-[var(--bg-surface-secondary)] px-1.5 py-0.5 font-mono text-[0.75rem] text-[var(--label-primary)]">
                        /api
                      </code>{' '}
                      接口。
                    </p>
                  </div>
                  <span className="rounded-full bg-[var(--bg-surface-secondary)] px-2.5 py-1 text-[0.75rem] font-medium text-[var(--label-tertiary)]">
                    待接入
                  </span>
                </div>
                <div className="mt-4 text-[0.8125rem] text-[var(--label-tertiary)]">
                  当前模块暂未绑定数据：{activeNavLabel}
                </div>
              </section>
            )}
          </div>
        </main>
      </div>
    </div>
  )
}

export default App
