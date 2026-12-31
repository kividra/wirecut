import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  LlmModelOption,
  LlmProviderType,
} from '@shared/types.ts'
import { api } from '../api.ts'

const FALLBACK_PRESETS: Record<LlmProviderType, LlmModelOption[]> = {
  none: [],
  openrouter: [
    {
      id: 'google/gemini-2.5-flash:online',
      label: 'google/gemini-2.5-flash:online',
      description: 'Fast, low-cost live web search',
      recommended: true,
    },
    {
      id: 'perplexity/sonar-pro',
      label: 'perplexity/sonar-pro',
      description: 'Native Perplexity deep search via OpenRouter',
    },
    {
      id: 'perplexity/sonar-deep-research',
      label: 'perplexity/sonar-deep-research',
      description: 'Multi-query deep web research',
    },
    {
      id: 'anthropic/claude-sonnet-4.5:online',
      label: 'anthropic/claude-sonnet-4.5:online',
      description: 'High-nuance source vetting with live search',
    },
    {
      id: 'openai/gpt-4.1-mini:online',
      label: 'openai/gpt-4.1-mini:online',
      description: 'Balanced speed and accuracy',
    },
  ],
  gemini: [
    {
      id: 'gemini-flash-latest',
      label: 'gemini-flash-latest',
      description: 'Fast, economical Flash with Google Search grounding',
      recommended: true,
    },
    {
      id: 'gemini-helium',
      label: 'gemini-helium',
      description: 'High-efficiency Gemini Helium model',
    },
    {
      id: 'gemini-pro-latest',
      label: 'gemini-pro-latest',
      description: 'Stronger reasoning for specialized fields',
    },
    {
      id: 'gemini-2.5-pro',
      label: 'gemini-2.5-pro',
      description: 'Deep synthesis & Google Search grounding',
    },
    {
      id: 'gemini-2.5-flash-lite',
      label: 'gemini-2.5-flash-lite',
      description: 'Ultra-fast, lowest cost',
    },
  ],
  perplexity: [
    {
      id: 'sonar-pro',
      label: 'sonar-pro',
      description: 'Deep citations & broad live web coverage',
      recommended: true,
    },
    {
      id: 'sonar-deep-research',
      label: 'sonar-deep-research',
      description: 'Exhaustive multi-step web search',
    },
    {
      id: 'sonar',
      label: 'sonar',
      description: 'Fastest & lowest-cost live web search',
    },
    {
      id: 'sonar-reasoning-pro',
      label: 'sonar-reasoning-pro',
      description: 'Chain-of-thought web search',
    },
  ],
  openai: [
    {
      id: 'gpt-4o-mini',
      label: 'gpt-4o-mini',
      description: 'Fast & economical Responses Web Search',
      recommended: true,
    },
    {
      id: 'gpt-4.1-mini',
      label: 'gpt-4.1-mini',
      description: 'Balanced accuracy & web search',
    },
    {
      id: 'gpt-4.1',
      label: 'gpt-4.1',
      description: 'Strongest general reasoning with web search',
    },
    {
      id: 'gpt-4o',
      label: 'gpt-4o',
      description: 'High-capability Responses Web Search',
    },
  ],
  anthropic: [
    {
      id: 'claude-3-5-haiku-latest',
      label: 'claude-3-5-haiku-latest',
      description: 'Fast & economical web search tool',
      recommended: true,
    },
    {
      id: 'claude-sonnet-4-5',
      label: 'claude-sonnet-4-5',
      description: 'Strong epistemic critique & web search',
    },
    {
      id: 'claude-opus-4-1',
      label: 'claude-opus-4-1',
      description: 'Maximum depth for niche domains',
    },
  ],
  ollama: [
    {
      id: 'llama3.2',
      label: 'llama3.2',
      description: 'Local Ollama model',
      recommended: true,
    },
    {
      id: 'qwen2.5:14b',
      label: 'qwen2.5:14b',
      description: 'Strong local structured JSON output',
    },
    {
      id: 'gemma3',
      label: 'gemma3',
      description: 'Local Gemma 3 model',
    },
  ],
  cheaperinference: [
    {
      id: 'gemini-flash-latest',
      label: 'gemini-flash-latest',
      description: 'Default custom OpenAI-compatible model',
      recommended: true,
    },
    {
      id: 'gpt-4o-mini',
      label: 'gpt-4o-mini',
      description: 'OpenAI-compatible fast model',
    },
  ],
}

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
  const reqSeqRef = useRef(0)

  const activeFetched = fetched?.provider === provider ? fetched : null
  const models = useMemo(
    () => activeFetched?.models ?? FALLBACK_PRESETS[provider] ?? [],
    [activeFetched, provider]
  )
  const source = activeFetched?.source ?? 'preset'
  const statusNote = activeFetched?.statusNote ?? null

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
      const nextModels =
        res.models.length > 0 ? res.models : (FALLBACK_PRESETS[provider] ?? [])
      setFetched({
        provider,
        models: nextModels,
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
        models: FALLBACK_PRESETS[provider] ?? [],
        source: 'preset',
        statusNote:
          err instanceof Error
            ? err.message
            : 'Could not load live models; using presets.',
      })
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false)
      }
    }
  }, [apiKey, baseUrl, provider])

  // Auto-fetch once on mount/provider switch when requested (e.g., SourceScoutModal with saved key)
  useEffect(() => {
    if (!autoFetch || provider === 'none' || provider === 'perplexity') return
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
        const nextModels =
          res.models.length > 0
            ? res.models
            : (FALLBACK_PRESETS[provider] ?? [])
        setFetched({
          provider,
          models: nextModels,
          source: res.source,
          statusNote: res.warning
            ? res.warning
            : res.source === 'live'
            ? `Loaded ${res.models.length} models from ${provider}.`
            : null,
        })
      })
      .catch(() => {
        // Keep preset fallback silently on background auto-fetch failure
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
          htmlFor={`${idPrefix}-select`}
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
              disabled={disabled || loading}
              onClick={() => void fetchLiveModels()}
              title="Query your provider API for live available models"
              style={{ padding: '2px 8px', fontSize: '0.73rem' }}
            >
              <RefreshCw size={11} className={loading ? 'spin' : undefined} />
              <span>{loading ? 'Loading…' : 'Fetch Models'}</span>
            </button>
          )}
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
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
              {m.recommended ? ' (Recommended)' : ''}
              {m.description ? ` — ${m.description}` : ''}
            </option>
          ))}
        </select>

        <input
          id={`${idPrefix}-input`}
          className="text-input"
          disabled={disabled}
          aria-label={`${label} ID`}
          placeholder={
            FALLBACK_PRESETS[provider]?.[0]?.id
              ? `Model ID (e.g., ${FALLBACK_PRESETS[provider][0].id})`
              : 'Enter exact model ID'
          }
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
