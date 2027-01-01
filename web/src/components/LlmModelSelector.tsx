import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { LlmModelOption, LlmProviderType } from '@shared/types.ts'
import { api } from '../api.ts'

export interface LlmModelSelectorProps {
  idPrefix: string
  provider: LlmProviderType
  value: string
  onChange: (nextModel: string) => void
  apiKey?: string
  baseUrl?: string
  disabled?: boolean
  label?: string
  autoFetch?: boolean
  headerAction?: React.ReactNode
}

export function LlmModelSelector({
  idPrefix,
  provider,
  value,
  onChange,
  apiKey,
  baseUrl,
  disabled = false,
  label = 'Model',
  autoFetch = false,
  headerAction,
}: LlmModelSelectorProps) {
  const [fetched, setFetched] = useState<{
    provider: LlmProviderType
    models: LlmModelOption[]
    source: 'live' | 'preset'
    statusNote: string | null
  } | null>(null)
  const [loading, setLoading] = useState(false)
  const [autoFetchDoneProvider, setAutoFetchDoneProvider] =
    useState<LlmProviderType | null>(null)
  const reqSeqRef = useRef(0)

  const activeFetched = fetched?.provider === provider ? fetched : null
  const models = useMemo(() => activeFetched?.models ?? [], [activeFetched])
  const source = activeFetched?.source ?? 'preset'
  const statusNote = activeFetched?.statusNote ?? null
  const isBusy =
    loading ||
    (autoFetch &&
      provider !== 'none' &&
      activeFetched === null &&
      autoFetchDoneProvider !== provider)

  const fetchLiveModels = useCallback(async () => {
    if (provider === 'none') return
    const seq = ++reqSeqRef.current
    setLoading(true)
    try {
      const res = await api.listLlmModels({
        provider,
        apiKey: apiKey?.trim() || undefined,
        baseUrl: baseUrl?.trim() || undefined,
      })
      if (seq !== reqSeqRef.current) return
      setFetched({
        provider,
        models: res.models,
        source: res.source,
        statusNote: res.warning
          ? res.warning
          : res.source === 'live'
          ? `Loaded ${res.models.length} models from ${provider}.`
          : null,
      })
    } catch (err) {
      if (seq !== reqSeqRef.current) return
      setFetched({
        provider,
        models: [],
        source: 'preset',
        statusNote:
          err instanceof Error
            ? err.message
            : 'Could not load live models; enter any model ID directly.',
      })
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false)
      }
    }
  }, [apiKey, baseUrl, provider])

  useEffect(() => {
    if (!autoFetch || provider === 'none') return
    let cancelled = false
    const seq = ++reqSeqRef.current
    void api
      .listLlmModels({
        provider,
        apiKey: apiKey?.trim() || undefined,
        baseUrl: baseUrl?.trim() || undefined,
      })
      .then((res) => {
        if (cancelled || seq !== reqSeqRef.current) return
        setFetched({
          provider,
          models: res.models,
          source: res.source,
          statusNote: res.warning
            ? res.warning
            : res.source === 'live'
            ? `Loaded ${res.models.length} models from ${provider}.`
            : null,
        })
      })
      .catch(() => {
        // Non-fatal: user can always type any model ID directly
      })
      .finally(() => {
        if (!cancelled && seq === reqSeqRef.current) {
          setAutoFetchDoneProvider(provider)
        }
      })
    return () => {
      cancelled = true
    }
    // Intentionally scoped to provider & autoFetch so typing in Settings doesn't spam requests
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider, autoFetch])

  const trimmed = value.trim()
  const knownIds = useMemo(() => new Set(models.map((m) => m.id)), [models])
  const isCustomValue = Boolean(trimmed) && !knownIds.has(trimmed)
  const canFetchLive = provider !== 'none' && provider !== 'perplexity'

  return (
    <div>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          marginBottom: 4,
        }}
      >
        <label
          htmlFor={`${idPrefix}-input`}
          className="field-label"
          style={{ margin: 0 }}
        >
          {label}
        </label>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {headerAction}
          {canFetchLive && (
            <button
              id={`${idPrefix}-fetch-btn`}
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={disabled || isBusy}
              onClick={() => void fetchLiveModels()}
              title="Query your provider API for live available models"
              style={{ padding: '2px 8px', fontSize: '0.73rem' }}
            >
              <RefreshCw size={11} className={isBusy ? 'spin' : undefined} />
              <span>{isBusy ? 'Loading…' : 'Fetch Models'}</span>
            </button>
          )}
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {models.length > 0 && (
          <select
            id={`${idPrefix}-select`}
            className="select-input"
            disabled={disabled}
            value={isCustomValue ? '__custom__' : trimmed}
            onChange={(e) => {
              const next = e.target.value
              if (next && next !== '__custom__') {
                onChange(next)
              }
            }}
          >
            {isCustomValue && (
              <option value="__custom__">{trimmed} (Custom)</option>
            )}
            {!trimmed && <option value="">Select a model…</option>}
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
                {m.description ? ` — ${m.description}` : ''}
              </option>
            ))}
          </select>
        )}

        <input
          id={`${idPrefix}-input`}
          className="text-input"
          disabled={disabled}
          aria-label={`${label} ID`}
          placeholder="Enter exact model ID or click Fetch Models"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          style={{ fontFamily: 'var(--font-mono)', fontSize: '0.8rem' }}
        />
      </div>

      {statusNote && (
        <div
          style={{
            marginTop: 4,
            fontSize: '0.73rem',
            color:
              source === 'live'
                ? 'var(--signal-positive)'
                : 'var(--ink-muted)',
          }}
        >
          {statusNote}
        </div>
      )}
    </div>
  )
}
