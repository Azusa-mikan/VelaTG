import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  Check,
  Cpu,
  Download,
  Eye,
  EyeOff,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Star,
  Trash2,
  X,
} from 'lucide-react'

import {
  fetchModelsConfig,
  fetchProviderModels,
  refreshModelsCatalog,
  updateModelsConfig,
} from '../api'
import type {
  ModelLimitInput,
  ModelLimitView,
  ModelsConfigResponse,
  ProviderType,
} from '../api'

interface ModelLimitDraft {
  maxContext: string
  maxOutput: string
}

interface ProviderDraft {
  localId: string
  originalName: string | null
  name: string
  type: ProviderType
  baseUrl: string
  apiKeyInput: string
  apiKeyMasked: string
  apiKeyConfigured: boolean
  models: string[]
  modelLimits: Record<string, ModelLimitDraft>
  limitMeta: Record<string, ModelLimitView>
}

const PROVIDER_TYPE_OPTIONS: { value: ProviderType; label: string }[] = [
  { value: 'openai-chat', label: 'OpenAI Chat Completions' },
  { value: 'openai-responses', label: 'OpenAI Responses' },
  { value: 'anthropic', label: 'Anthropic Messages' },
]

const DEFAULT_BASE_URLS: Record<ProviderType, string> = {
  'openai-chat': 'https://api.openai.com/v1',
  'openai-responses': 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
}

function toDrafts(data: ModelsConfigResponse): ProviderDraft[] {
  return data.providers.map((item, idx) => {
    const modelLimits: Record<string, ModelLimitDraft> = {}
    const limitMeta: Record<string, ModelLimitView> = {}
    for (const modelName of item.models) {
      const info = item.model_limits?.[modelName]
      modelLimits[modelName] = {
        maxContext:
          info?.manual_max_context !== null &&
          info?.manual_max_context !== undefined
            ? String(info.manual_max_context)
            : '',
        maxOutput:
          info?.manual_max_output !== null &&
          info?.manual_max_output !== undefined
            ? String(info.manual_max_output)
            : '',
      }
      if (info) {
        limitMeta[modelName] = info
      }
    }
    return {
      localId: `provider-${idx}-${item.name}`,
      originalName: item.name,
      name: item.name,
      type: item.type,
      baseUrl: item.base_url,
      apiKeyInput: '',
      apiKeyMasked: item.api_key_masked,
      apiKeyConfigured: item.api_key_configured,
      models: [...item.models],
      modelLimits,
      limitMeta,
    }
  })
}

function parsePositiveLimitInput(raw: string, label: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${label}必须是正整数`)
  }
  const num = Number(trimmed)
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`${label}必须大于 0`)
  }
  return num
}

function formatTokenShort(val: number | null | undefined): string {
  if (val === null || val === undefined) return '--'
  return val.toLocaleString('en-US')
}

function buildUniqueProviderName(existing: ProviderDraft[]): string {
  const used = new Set(existing.map((item) => item.name.trim()))
  let index = 1
  while (used.has(`provider-${index}`)) {
    index += 1
  }
  return `provider-${index}`
}

export function ModelsPanel() {
  const [savedConfig, setSavedConfig] = useState<ModelsConfigResponse | null>(
    null,
  )
  const [providers, setProviders] = useState<ProviderDraft[]>([])
  const [selectedLocalId, setSelectedLocalId] = useState<string | null>(null)
  const [defaultProvider, setDefaultProvider] = useState<string>('')
  const [defaultModel, setDefaultModel] = useState<string>('')
  const [newModelInput, setNewModelInput] = useState<string>('')
  const [showApiKey, setShowApiKey] = useState<boolean>(false)

  const [loading, setLoading] = useState<boolean>(true)
  const [saving, setSaving] = useState<boolean>(false)
  const [syncingCatalog, setSyncingCatalog] = useState<boolean>(false)
  const [fetchingModels, setFetchingModels] = useState<boolean>(false)
  const [remoteModels, setRemoteModels] = useState<string[] | null>(null)
  const [remoteSearch, setRemoteSearch] = useState<string>('')
  const [selectedRemoteModels, setSelectedRemoteModels] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const abortRef = useRef<AbortController | null>(null)
  const noticeTimerRef = useRef<number | null>(null)
  const draftCounterRef = useRef<number>(0)

  const applyServerConfig = useCallback(
    (data: ModelsConfigResponse, preferName?: string) => {
      const drafts = toDrafts(data)
      setSavedConfig(data)
      setProviders(drafts)
      setDefaultProvider(data.default_provider)
      setDefaultModel(data.default_model)
      setNewModelInput('')
      setShowApiKey(false)
      setRemoteModels(null)
      setRemoteSearch('')
      setSelectedRemoteModels([])

      const matched =
        (preferName && drafts.find((d) => d.name === preferName)) ||
        drafts.find((d) => d.name === data.default_provider) ||
        drafts[0] ||
        null
      setSelectedLocalId(matched ? matched.localId : null)
    },
    [],
  )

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

    fetchModelsConfig(controller.signal)
      .then((data) => {
        applyServerConfig(data)
        setError(null)
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return
        }
        const message =
          err instanceof Error ? err.message : '无法加载模型与提供商配置'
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

  const selectedProvider = useMemo(
    () => providers.find((item) => item.localId === selectedLocalId) ?? null,
    [providers, selectedLocalId],
  )

  const hasUnsavedChanges = useMemo(() => {
    if (!savedConfig) return false
    if (
      defaultProvider !== savedConfig.default_provider ||
      defaultModel !== savedConfig.default_model ||
      providers.length !== savedConfig.providers.length
    ) {
      return true
    }

    for (let i = 0; i < providers.length; i += 1) {
      const draft = providers[i]
      const orig = savedConfig.providers[i]
      if (!orig) return true
      if (
        draft.name !== orig.name ||
        draft.type !== orig.type ||
        draft.baseUrl !== orig.base_url ||
        draft.apiKeyInput.trim() !== '' ||
        draft.models.length !== orig.models.length
      ) {
        return true
      }
      for (let m = 0; m < draft.models.length; m += 1) {
        const modelName = draft.models[m]
        if (modelName !== orig.models[m]) return true

        const curLimit = draft.modelLimits[modelName] ?? {
          maxContext: '',
          maxOutput: '',
        }
        const origInfo = orig.model_limits?.[modelName]
        const origCtx =
          origInfo?.manual_max_context !== null &&
          origInfo?.manual_max_context !== undefined
            ? String(origInfo.manual_max_context)
            : ''
        const origOut =
          origInfo?.manual_max_output !== null &&
          origInfo?.manual_max_output !== undefined
            ? String(origInfo.manual_max_output)
            : ''
        if (
          curLimit.maxContext.trim() !== origCtx ||
          curLimit.maxOutput.trim() !== origOut
        ) {
          return true
        }
      }
    }
    return false
  }, [defaultModel, defaultProvider, providers, savedConfig])

  const updateSelectedProvider = useCallback(
    (updater: (current: ProviderDraft) => ProviderDraft) => {
      if (!selectedLocalId) return
      setProviders((prev) =>
        prev.map((item) =>
          item.localId === selectedLocalId ? updater(item) : item,
        ),
      )
    },
    [selectedLocalId],
  )

  const handleSelectProvider = useCallback((localId: string) => {
    setSelectedLocalId(localId)
    setNewModelInput('')
    setShowApiKey(false)
    setRemoteModels(null)
    setRemoteSearch('')
    setSelectedRemoteModels([])
    setError(null)
  }, [])

  const handleAddProvider = useCallback(() => {
    draftCounterRef.current += 1
    const newName = buildUniqueProviderName(providers)
    const newDraft: ProviderDraft = {
      localId: `draft-${draftCounterRef.current}`,
      originalName: null,
      name: newName,
      type: 'openai-chat',
      baseUrl: DEFAULT_BASE_URLS['openai-chat'],
      apiKeyInput: '',
      apiKeyMasked: '',
      apiKeyConfigured: false,
      models: ['gpt-4o'],
      modelLimits: {
        'gpt-4o': { maxContext: '', maxOutput: '' },
      },
      limitMeta: {},
    }
    setProviders((prev) => [...prev, newDraft])
    setSelectedLocalId(newDraft.localId)
    setNewModelInput('')
    setShowApiKey(false)
    setRemoteModels(null)
    setRemoteSearch('')
    setSelectedRemoteModels([])
    setError(null)
  }, [providers])

  const handleDeleteSelectedProvider = useCallback(() => {
    if (!selectedProvider || providers.length <= 1) return

    const remaining = providers.filter(
      (item) => item.localId !== selectedProvider.localId,
    )
    setProviders(remaining)

    const nextSelected = remaining[0] ?? null
    setSelectedLocalId(nextSelected ? nextSelected.localId : null)

    if (defaultProvider === selectedProvider.name && nextSelected) {
      setDefaultProvider(nextSelected.name)
      setDefaultModel(nextSelected.models[0] ?? '')
    }
    setRemoteModels(null)
    setRemoteSearch('')
    setSelectedRemoteModels([])
    setError(null)
  }, [defaultProvider, providers, selectedProvider])

  const handleNameChange = useCallback(
    (nextName: string) => {
      if (!selectedProvider) return
      const prevName = selectedProvider.name
      updateSelectedProvider((cur) => ({ ...cur, name: nextName }))
      if (defaultProvider === prevName) {
        setDefaultProvider(nextName)
      }
    },
    [defaultProvider, selectedProvider, updateSelectedProvider],
  )

  const handleTypeChange = useCallback(
    (nextType: ProviderType) => {
      if (!selectedProvider) return
      updateSelectedProvider((cur) => {
        const isStillDefaultBase =
          cur.baseUrl === DEFAULT_BASE_URLS[cur.type] || !cur.baseUrl.trim()
        return {
          ...cur,
          type: nextType,
          baseUrl: isStillDefaultBase
            ? DEFAULT_BASE_URLS[nextType]
            : cur.baseUrl,
        }
      })
    },
    [selectedProvider, updateSelectedProvider],
  )

  const handleAddModels = useCallback(() => {
    if (!selectedProvider) return
    const tokens = newModelInput
      .split(/[\s,，;；]+/)
      .map((item) => item.trim())
      .filter(Boolean)

    if (tokens.length === 0) return

    updateSelectedProvider((cur) => {
      const nextModels = [...cur.models]
      const nextLimits = { ...cur.modelLimits }
      for (const token of tokens) {
        if (!nextModels.includes(token)) {
          nextModels.push(token)
          if (!nextLimits[token]) {
            nextLimits[token] = { maxContext: '', maxOutput: '' }
          }
        }
      }
      return { ...cur, models: nextModels, modelLimits: nextLimits }
    })
    setNewModelInput('')
    setError(null)
  }, [newModelInput, selectedProvider, updateSelectedProvider])

  const handleRemoveModel = useCallback(
    (modelName: string) => {
      if (!selectedProvider) return
      const nextModels = selectedProvider.models.filter((m) => m !== modelName)
      updateSelectedProvider((cur) => {
        const nextLimits = { ...cur.modelLimits }
        delete nextLimits[modelName]
        return { ...cur, models: nextModels, modelLimits: nextLimits }
      })

      if (
        defaultProvider === selectedProvider.name &&
        defaultModel === modelName
      ) {
        setDefaultModel(nextModels[0] ?? '')
      }
    },
    [defaultModel, defaultProvider, selectedProvider, updateSelectedProvider],
  )

  const handleLimitChange = useCallback(
    (
      modelName: string,
      field: 'maxContext' | 'maxOutput',
      value: string,
    ) => {
      updateSelectedProvider((cur) => {
        const existing = cur.modelLimits[modelName] ?? {
          maxContext: '',
          maxOutput: '',
        }
        return {
          ...cur,
          modelLimits: {
            ...cur.modelLimits,
            [modelName]: {
              ...existing,
              [field]: value,
            },
          },
        }
      })
      setError(null)
    },
    [updateSelectedProvider],
  )

  const handleSetDefaultModel = useCallback(
    (providerName: string, modelName: string) => {
      setDefaultProvider(providerName)
      setDefaultModel(modelName)
      setError(null)
    },
    [],
  )

  const handleReset = useCallback(() => {
    if (!savedConfig) return
    applyServerConfig(savedConfig, selectedProvider?.originalName ?? undefined)
    setError(null)
  }, [applyServerConfig, savedConfig, selectedProvider])

  const handleRefreshCatalog = useCallback(async () => {
    setSyncingCatalog(true)
    setError(null)
    setNotice(null)

    try {
      const refreshed = await refreshModelsCatalog()
      setSavedConfig(refreshed)
      if (!hasUnsavedChanges) {
        applyServerConfig(refreshed, selectedProvider?.name)
      } else {
        setProviders((prev) =>
          prev.map((draft) => {
            const matched = refreshed.providers.find(
              (p) =>
                p.name === draft.originalName || p.name === draft.name.trim(),
            )
            return matched
              ? { ...draft, limitMeta: { ...matched.model_limits } }
              : draft
          }),
        )
      }
      showNotice(
        `已同步 models.dev（${refreshed.catalog_model_count} 条索引）`,
      )
    } catch (err) {
      const message =
        err instanceof Error ? err.message : '同步 models.dev 失败'
      setError(message)
    } finally {
      setSyncingCatalog(false)
    }
  }, [
    applyServerConfig,
    hasUnsavedChanges,
    selectedProvider,
    showNotice,
  ])

  const filteredRemoteModels = useMemo(() => {
    if (!remoteModels) return []
    const kw = remoteSearch.trim().toLowerCase()
    if (!kw) return remoteModels
    return remoteModels.filter((id) => id.toLowerCase().includes(kw))
  }, [remoteModels, remoteSearch])

  const handleFetchRemoteModels = useCallback(async () => {
    if (!selectedProvider) return
    const trimmedBase = selectedProvider.baseUrl.trim()
    if (!trimmedBase) {
      setError('请先填写 API Base URL')
      return
    }

    setFetchingModels(true)
    setError(null)
    setNotice(null)

    try {
      const res = await fetchProviderModels({
        type: selectedProvider.type,
        base_url: trimmedBase,
        api_key: selectedProvider.apiKeyInput.trim() || null,
        original_name: selectedProvider.originalName,
      })
      setRemoteModels(res.models)
      setRemoteSearch('')
      setSelectedRemoteModels([])
      showNotice(`已获取 ${res.total} 个远程模型`)
    } catch (err) {
      const message =
        err instanceof Error ? err.message : '获取远程模型列表失败'
      setError(message)
    } finally {
      setFetchingModels(false)
    }
  }, [selectedProvider, showNotice])

  const handleToggleRemoteModel = useCallback((modelId: string) => {
    setSelectedRemoteModels((prev) =>
      prev.includes(modelId)
        ? prev.filter((item) => item !== modelId)
        : [...prev, modelId],
    )
  }, [])

  const handleSelectAllFilteredRemote = useCallback(() => {
    if (!selectedProvider) return
    const existingSet = new Set(selectedProvider.models)
    const available = filteredRemoteModels.filter((id) => !existingSet.has(id))
    if (available.length === 0) return

    setSelectedRemoteModels((prev) => {
      const next = new Set(prev)
      const allPicked = available.every((id) => next.has(id))
      if (allPicked) {
        for (const id of available) next.delete(id)
      } else {
        for (const id of available) next.add(id)
      }
      return Array.from(next)
    })
  }, [filteredRemoteModels, selectedProvider])

  const handleAddSelectedRemoteModels = useCallback(() => {
    if (!selectedProvider || selectedRemoteModels.length === 0) return

    const existingSet = new Set(selectedProvider.models)
    const toAdd = selectedRemoteModels.filter((id) => !existingSet.has(id))
    if (toAdd.length === 0) {
      setRemoteModels(null)
      setSelectedRemoteModels([])
      return
    }

    const wasEmpty = selectedProvider.models.length === 0
    updateSelectedProvider((cur) => {
      const nextModels = [...cur.models]
      const nextLimits = { ...cur.modelLimits }
      for (const id of toAdd) {
        if (!nextModels.includes(id)) {
          nextModels.push(id)
          if (!nextLimits[id]) {
            nextLimits[id] = { maxContext: '', maxOutput: '' }
          }
        }
      }
      return { ...cur, models: nextModels, modelLimits: nextLimits }
    })

    if (wasEmpty && defaultProvider === selectedProvider.name && !defaultModel) {
      setDefaultModel(toAdd[0])
    }

    setRemoteModels(null)
    setRemoteSearch('')
    setSelectedRemoteModels([])
    showNotice(`已添加 ${toAdd.length} 个模型，记得保存配置`)
  }, [
    defaultModel,
    defaultProvider,
    selectedProvider,
    selectedRemoteModels,
    showNotice,
    updateSelectedProvider,
  ])

  const handleSave = useCallback(async () => {
    setSaving(true)
    setError(null)
    setNotice(null)

    try {
      const payloadProviders = providers.map((item) => {
        const model_limits: Record<string, ModelLimitInput> = {}
        for (const modelName of item.models) {
          const limitDraft = item.modelLimits[modelName]
          if (!limitDraft) continue
          const maxContext = parsePositiveLimitInput(
            limitDraft.maxContext,
            `${modelName} 最大上下文`,
          )
          const maxOutput = parsePositiveLimitInput(
            limitDraft.maxOutput,
            `${modelName} 最大输出 Token`,
          )
          if (maxContext !== null || maxOutput !== null) {
            model_limits[modelName] = {
              max_context: maxContext,
              max_output: maxOutput,
            }
          }
        }
        return {
          name: item.name.trim(),
          original_name: item.originalName,
          type: item.type,
          base_url: item.baseUrl.trim(),
          api_key: item.apiKeyInput.trim() ? item.apiKeyInput.trim() : null,
          models: item.models,
          model_limits,
        }
      })

      const updated = await updateModelsConfig({
        default_provider: defaultProvider.trim(),
        default_model: defaultModel.trim(),
        providers: payloadProviders,
      })
      applyServerConfig(updated, selectedProvider?.name.trim())
      showNotice('已保存并生效')
    } catch (err) {
      const message =
        err instanceof Error ? err.message : '保存模型配置失败'
      setError(message)
    } finally {
      setSaving(false)
    }
  }, [
    applyServerConfig,
    defaultModel,
    defaultProvider,
    providers,
    selectedProvider,
    showNotice,
  ])

  return (
    <section className="apple-card grid min-h-[36rem] grid-cols-1 overflow-hidden lg:h-[calc(100vh-11.5rem)] lg:grid-cols-[19rem_minmax(0,1fr)]">
      {/* Left column: Provider list */}
      <div className="flex min-h-0 flex-col border-b border-[var(--separator)] lg:border-b-0 lg:border-r">
        <div className="flex items-center justify-between border-b border-[var(--separator)] px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="text-[0.875rem] font-semibold text-[var(--label-primary)]">
              提供商
            </span>
            <span className="rounded-full bg-[var(--bg-surface-secondary)] px-2 py-0.5 font-mono text-[0.6875rem] tabular-nums text-[var(--label-secondary)]">
              {providers.length}
            </span>
          </div>

          <button
            type="button"
            onClick={handleAddProvider}
            disabled={loading || saving}
            className="apple-btn-secondary apple-focus-ring h-7 px-2.5 text-[0.75rem]"
          >
            <Plus className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span>新增</span>
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {loading ? (
            <div className="px-3 py-6 text-[0.8125rem] text-[var(--label-tertiary)]">
              正在加载提供商列表...
            </div>
          ) : providers.length === 0 ? (
            <div className="px-3 py-8 text-center text-[0.8125rem] text-[var(--label-tertiary)]">
              暂无提供商
            </div>
          ) : (
            <div className="space-y-1">
              {providers.map((item) => {
                const isSelected = item.localId === selectedLocalId
                const isDefault = item.name === defaultProvider
                return (
                  <button
                    key={item.localId}
                    type="button"
                    onClick={() => handleSelectProvider(item.localId)}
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
                      <Cpu className="h-3.5 w-3.5" />
                    </div>

                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-mono text-[0.8125rem] font-semibold text-[var(--label-primary)]">
                          {item.name || '未命名'}
                        </span>
                        {isDefault && (
                          <span className="shrink-0 rounded-full bg-[var(--status-green-soft)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--status-green)]">
                            默认
                          </span>
                        )}
                      </div>

                      <div className="flex items-center justify-between gap-2 font-mono text-[0.6875rem] text-[var(--label-tertiary)]">
                        <span className="truncate">{item.type}</span>
                        <span className="shrink-0 tabular-nums text-[var(--label-secondary)]">
                          {item.models.length} 个模型
                        </span>
                      </div>
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </div>

        {/* Global default summary */}
        <div className="border-t border-[var(--separator)] bg-[var(--bg-inset)] px-4 py-3">
          <div className="text-[0.75rem] text-[var(--label-tertiary)]">全局默认模型</div>
          <div className="mt-1 truncate font-mono text-[0.8125rem] font-medium text-[var(--label-primary)]">
            {defaultProvider || '--'} / {defaultModel || '--'}
          </div>
        </div>
      </div>

      {/* Right column: Selected provider details */}
      <div className="flex min-h-0 flex-col bg-[var(--bg-inset)]">
        {/* Top action bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--separator)] bg-[var(--bg-surface)] px-5 py-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="font-mono text-[0.875rem] font-semibold text-[var(--label-primary)]">
              {selectedProvider ? selectedProvider.name || '新提供商' : '模型配置'}
            </span>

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

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleRefreshCatalog()}
              disabled={syncingCatalog || saving || loading}
              title={
                savedConfig?.catalog_model_count
                  ? `已缓存 ${savedConfig.catalog_model_count} 条 models.dev 索引`
                  : '从 models.dev 同步上下文与输出限额'
              }
              className="apple-btn-secondary apple-focus-ring h-8 px-2.5 text-[0.75rem]"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${syncingCatalog ? 'animate-spin text-[var(--accent)]' : ''}`}
              />
              <span>{syncingCatalog ? '同步中...' : '同步 models.dev'}</span>
            </button>

            <button
              type="button"
              onClick={handleDeleteSelectedProvider}
              disabled={!selectedProvider || providers.length <= 1 || saving}
              className="apple-btn-destructive apple-focus-ring h-8 px-2.5 text-[0.75rem]"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>删除提供商</span>
            </button>

            <button
              type="button"
              onClick={handleReset}
              disabled={!hasUnsavedChanges || saving || loading}
              className="apple-btn-secondary apple-focus-ring h-8 px-2.5 text-[0.75rem]"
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

        {/* Scrollable editor area */}
        <div className="min-h-0 flex-1 overflow-y-auto p-5">
          {error && (
            <div className="apple-inset mb-4 flex items-center gap-2 border-[var(--status-red)]/35 bg-[var(--status-red-soft)] px-3.5 py-2.5">
              <AlertCircle className="h-4 w-4 shrink-0 text-[var(--status-red)]" />
              <span className="break-words text-[0.8125rem] font-medium text-[var(--status-red)]">
                {error}
              </span>
            </div>
          )}

          {loading ? (
            <div className="py-8 text-[0.8125rem] text-[var(--label-tertiary)]">
              正在加载配置...
            </div>
          ) : !selectedProvider ? (
            <div className="py-8 text-[0.8125rem] text-[var(--label-tertiary)]">
              从左侧选择一个提供商进行配置
            </div>
          ) : (
            <div className="space-y-5">
              {/* Basic connection params */}
              <div className="apple-card grid grid-cols-1 gap-4 p-4 md:grid-cols-2">
                <div>
                  <label
                    htmlFor="provider-name"
                    className="mb-1.5 block text-[0.8125rem] font-medium text-[var(--label-secondary)]"
                  >
                    提供商名称
                  </label>
                  <input
                    id="provider-name"
                    type="text"
                    value={selectedProvider.name}
                    onChange={(e) => handleNameChange(e.target.value)}
                    disabled={saving}
                    placeholder="例如 openai / anthropic"
                    className="apple-input px-3 py-2 font-mono text-[0.8125rem]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="provider-type"
                    className="mb-1.5 block text-[0.8125rem] font-medium text-[var(--label-secondary)]"
                  >
                    协议类型
                  </label>
                  <select
                    id="provider-type"
                    value={selectedProvider.type}
                    onChange={(e) =>
                      handleTypeChange(e.target.value as ProviderType)
                    }
                    disabled={saving}
                    className="apple-input px-3 py-2 font-mono text-[0.8125rem]"
                  >
                    {PROVIDER_TYPE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label} ({opt.value})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="md:col-span-2">
                  <label
                    htmlFor="provider-base-url"
                    className="mb-1.5 block text-[0.8125rem] font-medium text-[var(--label-secondary)]"
                  >
                    API Base URL
                  </label>
                  <input
                    id="provider-base-url"
                    type="url"
                    value={selectedProvider.baseUrl}
                    onChange={(e) =>
                      updateSelectedProvider((cur) => ({
                        ...cur,
                        baseUrl: e.target.value,
                      }))
                    }
                    disabled={saving}
                    placeholder="https://api.openai.com/v1"
                    className="apple-input px-3 py-2 font-mono text-[0.8125rem]"
                  />
                </div>

                <div className="md:col-span-2">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <label
                      htmlFor="provider-api-key"
                      className="text-[0.8125rem] font-medium text-[var(--label-secondary)]"
                    >
                      API Key
                    </label>
                    <span className="font-mono text-[0.75rem] text-[var(--label-tertiary)]">
                      {selectedProvider.originalName !== null &&
                      selectedProvider.apiKeyConfigured
                        ? `当前：${selectedProvider.apiKeyMasked}`
                        : '新增提供商必填'}
                    </span>
                  </div>

                  <div className="relative flex items-center">
                    <input
                      id="provider-api-key"
                      type={showApiKey ? 'text' : 'password'}
                      value={selectedProvider.apiKeyInput}
                      onChange={(e) =>
                        updateSelectedProvider((cur) => ({
                          ...cur,
                          apiKeyInput: e.target.value,
                        }))
                      }
                      disabled={saving}
                      autoComplete="new-password"
                      placeholder={
                        selectedProvider.originalName !== null &&
                        selectedProvider.apiKeyConfigured
                          ? `留空保持当前密钥（${selectedProvider.apiKeyMasked}）`
                          : '输入 API Key'
                      }
                      className="apple-input py-2 pl-3 pr-9 font-mono text-[0.8125rem]"
                    />
                    <button
                      type="button"
                      onClick={() => setShowApiKey((prev) => !prev)}
                      aria-label={showApiKey ? '隐藏 API Key' : '显示 API Key'}
                      className="apple-focus-ring absolute right-2.5 rounded p-0.5 text-[var(--label-tertiary)] transition-colors hover:text-[var(--label-primary)]"
                    >
                      {showApiKey ? (
                        <EyeOff className="h-3.5 w-3.5" />
                      ) : (
                        <Eye className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                </div>
              </div>

              {/* Models management */}
              <div className="apple-card overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--separator)] px-4 py-3">
                  <div className="flex items-center gap-2">
                    <span className="text-[0.875rem] font-semibold text-[var(--label-primary)]">
                      模型列表
                    </span>
                    <span className="rounded-full bg-[var(--bg-surface-secondary)] px-2 py-0.5 font-mono text-[0.6875rem] tabular-nums text-[var(--label-secondary)]">
                      {selectedProvider.models.length}
                    </span>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="hidden text-[0.75rem] text-[var(--label-tertiary)] sm:inline">
                      至少保留 1 个模型，可点击设为全局默认
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleFetchRemoteModels()}
                      disabled={saving || fetchingModels}
                      className="apple-btn-secondary apple-focus-ring h-7 shrink-0 px-2.5 text-[0.75rem]"
                    >
                      <Download
                        className={`h-3.5 w-3.5 text-[var(--accent)] ${
                          fetchingModels ? 'animate-pulse' : ''
                        }`}
                      />
                      <span>
                        {fetchingModels ? '获取中...' : '获取模型'}
                      </span>
                    </button>
                  </div>
                </div>

                <div className="border-b border-[var(--separator)] p-3">
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={newModelInput}
                      onChange={(e) => setNewModelInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          handleAddModels()
                        }
                      }}
                      disabled={saving}
                      placeholder="输入模型名（支持逗号或空格分隔批量添加）"
                      className="apple-input min-w-0 flex-1 px-3 py-1.5 font-mono text-[0.8125rem]"
                    />
                    <button
                      type="button"
                      onClick={handleAddModels}
                      disabled={saving || !newModelInput.trim()}
                      className="apple-btn-secondary apple-focus-ring h-8 shrink-0 px-3 text-[0.75rem]"
                    >
                      <Plus className="h-3.5 w-3.5 text-[var(--accent)]" />
                      <span>添加模型</span>
                    </button>
                  </div>
                </div>

                {remoteModels !== null && (
                  <div className="border-b border-[var(--separator)] bg-[var(--bg-inset)] p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5">
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <div className="relative min-w-0 flex-1">
                          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--label-tertiary)]" />
                          <input
                            type="text"
                            value={remoteSearch}
                            onChange={(e) => setRemoteSearch(e.target.value)}
                            placeholder="搜索远程模型..."
                            className="apple-input bg-[var(--bg-surface)] py-1.5 pl-8 pr-2.5 font-mono text-[0.75rem]"
                          />
                        </div>
                        <span className="shrink-0 font-mono text-[0.75rem] tabular-nums text-[var(--label-tertiary)]">
                          {filteredRemoteModels.length}/{remoteModels.length}
                        </span>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          onClick={handleSelectAllFilteredRemote}
                          className="apple-btn-secondary apple-focus-ring h-7 px-2.5 text-[0.75rem]"
                        >
                          全选可见
                        </button>
                        <button
                          type="button"
                          onClick={handleAddSelectedRemoteModels}
                          disabled={selectedRemoteModels.length === 0}
                          className="apple-btn-primary apple-focus-ring h-7 px-2.5 text-[0.75rem]"
                        >
                          <Check className="h-3 w-3" />
                          <span>
                            添加所选 ({selectedRemoteModels.length})
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setRemoteModels(null)
                            setRemoteSearch('')
                            setSelectedRemoteModels([])
                          }}
                          title="关闭远程模型列表"
                          aria-label="关闭远程模型列表"
                          className="apple-focus-ring rounded-md p-1 text-[var(--label-tertiary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--label-primary)]"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    {filteredRemoteModels.length === 0 ? (
                      <div className="py-5 text-center text-[0.8125rem] text-[var(--label-tertiary)]">
                        {remoteModels.length === 0
                          ? '上游未返回任何模型'
                          : '没有匹配的模型'}
                      </div>
                    ) : (
                      <div className="max-h-56 divide-y divide-[var(--separator)] overflow-y-auto rounded-xl border border-[var(--separator)] bg-[var(--bg-surface)]">
                        {filteredRemoteModels.map((modelId) => {
                          const alreadyAdded =
                            selectedProvider.models.includes(modelId)
                          const isChecked =
                            selectedRemoteModels.includes(modelId)
                          return (
                            <button
                              key={modelId}
                              type="button"
                              disabled={alreadyAdded}
                              onClick={() => handleToggleRemoteModel(modelId)}
                              className={`apple-focus-ring flex w-full items-center justify-between gap-3 px-3 py-2 text-left font-mono text-[0.75rem] transition-colors ${
                                alreadyAdded
                                  ? 'cursor-default opacity-50'
                                  : isChecked
                                    ? 'bg-[var(--accent-soft)] text-[var(--label-primary)]'
                                    : 'text-[var(--label-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--label-primary)]'
                              }`}
                            >
                              <div className="flex min-w-0 items-center gap-2.5">
                                <span
                                  className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                                    alreadyAdded
                                      ? 'border-[var(--separator)] bg-[var(--bg-inset)]'
                                      : isChecked
                                        ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-contrast)]'
                                        : 'border-[var(--separator-strong)] bg-[var(--bg-inset)]'
                                  }`}
                                >
                                  {(alreadyAdded || isChecked) && (
                                    <Check className="h-2.5 w-2.5" />
                                  )}
                                </span>
                                <span className="truncate">{modelId}</span>
                              </div>
                              {alreadyAdded && (
                                <span className="shrink-0 rounded-full bg-[var(--bg-surface-secondary)] px-2 py-0.5 text-[0.6875rem] text-[var(--label-tertiary)]">
                                  已添加
                                </span>
                              )}
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )}

                {selectedProvider.models.length === 0 ? (
                  <div className="px-4 py-6 text-center text-[0.8125rem] font-medium text-[var(--status-orange)]">
                    当前提供商暂无模型，请至少添加一个模型后再保存
                  </div>
                ) : (
                  <div className="divide-y divide-[var(--separator)]">
                    {selectedProvider.models.map((modelName) => {
                      const isGlobalDefault =
                        defaultProvider === selectedProvider.name &&
                        defaultModel === modelName
                      const limitDraft = selectedProvider.modelLimits[
                        modelName
                      ] ?? {
                        maxContext: '',
                        maxOutput: '',
                      }
                      const meta = selectedProvider.limitMeta[modelName]
                      const hasManualLimit =
                        limitDraft.maxContext.trim() !== '' ||
                        limitDraft.maxOutput.trim() !== ''
                      return (
                        <div
                          key={modelName}
                          className="space-y-2.5 px-4 py-3 transition-colors hover:bg-[var(--bg-surface-hover)]"
                        >
                          <div className="flex items-center justify-between gap-3">
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="truncate font-mono text-[0.8125rem] font-medium text-[var(--label-primary)]">
                                {modelName}
                              </span>
                              {hasManualLimit ? (
                                <span className="shrink-0 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--accent)]">
                                  手动覆盖
                                </span>
                              ) : meta?.source === 'models.dev' ? (
                                <span className="shrink-0 rounded-full bg-[var(--bg-surface-secondary)] px-2 py-0.5 font-mono text-[0.6875rem] text-[var(--label-secondary)]">
                                  models.dev
                                </span>
                              ) : null}
                            </div>

                            <div className="flex shrink-0 items-center gap-2">
                              {isGlobalDefault ? (
                                <span className="inline-flex items-center gap-1 rounded-full bg-[var(--status-green-soft)] px-2.5 py-0.5 text-[0.6875rem] font-medium text-[var(--status-green)]">
                                  <Star className="h-3 w-3" />
                                  <span>当前默认</span>
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleSetDefaultModel(
                                      selectedProvider.name,
                                      modelName,
                                    )
                                  }
                                  disabled={saving}
                                  className="apple-btn-secondary apple-focus-ring h-6 px-2.5 text-[0.6875rem]"
                                >
                                  设为默认
                                </button>
                              )}

                              <button
                                type="button"
                                onClick={() => handleRemoveModel(modelName)}
                                disabled={saving}
                                title="移除模型"
                                aria-label={`移除模型 ${modelName}`}
                                className="apple-focus-ring rounded-md p-1 text-[var(--label-tertiary)] transition-colors hover:bg-[var(--status-red-soft)] hover:text-[var(--status-red)]"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>

                          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                            <div className="apple-inset flex items-center gap-2 px-3 py-1.5">
                              <span className="shrink-0 text-[0.75rem] text-[var(--label-tertiary)]">
                                上下文
                              </span>
                              <input
                                type="text"
                                inputMode="numeric"
                                value={limitDraft.maxContext}
                                onChange={(e) =>
                                  handleLimitChange(
                                    modelName,
                                    'maxContext',
                                    e.target.value,
                                  )
                                }
                                disabled={saving}
                                placeholder={
                                  meta?.auto_max_context
                                    ? `自动: ${formatTokenShort(meta.auto_max_context)}`
                                    : '留空自动获取'
                                }
                                className="min-w-0 flex-1 bg-transparent text-right font-mono text-[0.75rem] tabular-nums text-[var(--label-primary)] placeholder-[var(--label-tertiary)] outline-none"
                              />
                            </div>

                            <div className="apple-inset flex items-center gap-2 px-3 py-1.5">
                              <span className="shrink-0 text-[0.75rem] text-[var(--label-tertiary)]">
                                输出上限
                              </span>
                              <input
                                type="text"
                                inputMode="numeric"
                                value={limitDraft.maxOutput}
                                onChange={(e) =>
                                  handleLimitChange(
                                    modelName,
                                    'maxOutput',
                                    e.target.value,
                                  )
                                }
                                disabled={saving}
                                placeholder={
                                  meta?.auto_max_output
                                    ? `自动: ${formatTokenShort(meta.auto_max_output)}`
                                    : '留空不限'
                                }
                                className="min-w-0 flex-1 bg-transparent text-right font-mono text-[0.75rem] tabular-nums text-[var(--label-primary)] placeholder-[var(--label-tertiary)] outline-none"
                              />
                            </div>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  )
}
