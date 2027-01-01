import { RotateCcw, Rss, Sparkles, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import {
  CHEAPER_INFERENCE_BASE_URL,
  DEFAULT_CROSS_ENCODER_MODEL,
  DEFAULT_EMBEDDING_MODELS,
  DEFAULT_LLM_MODELS,
  DEFAULT_LOCAL_EMBEDDING_MODEL,
  OLLAMA_DEFAULT_BASE_URL,
  OPENROUTER_BASE_URL,
  PERPLEXITY_BASE_URL,
  SYNC_INTERVAL_MINUTES,
  TOPIC_NAME_MIN_LENGTH,
  TOPIC_WEIGHT,
} from '@shared/constants.ts'
import {
  RANKING_FEATURE_META,
  SIGNAL_DEFINITIONS,
} from '@shared/metrics.ts'
import type {
  DiversityMode,
  EmbeddingProviderType,
  EmbeddingTextStrategy,
  ExplorationMode,
  LlmProviderType,
  RankingFeatureKey,
  RankingModelState,
  SignalKind,
  Topic,
  UserProfile,
} from '@shared/types.ts'
import { api } from '../api.ts'
import { HelpTip } from './HelpTip.tsx'
import { LlmModelSelector } from './LlmModelSelector.tsx'

const FEATURE_KEYS = Object.keys(RANKING_FEATURE_META) as RankingFeatureKey[]
const SIGNAL_GUIDE_ORDER: SignalKind[] = [
  'peer_review',
  'specialist_endorsement',
  'practitioner_adoption',
  'generalist_discussion',
  'unvetted_preprint',
]

interface OnboardingModalProps {
  topics: Topic[]
  antiInterestsText: string
  onComplete: (payload: {
    antiInterestsText: string
    topics: Array<{
      id?: string
      name: string
      description: string
      enabled: boolean
      weight?: number
    }>
  }) => Promise<void>
}

export function OnboardingModal({
  topics,
  antiInterestsText,
  onComplete,
}: OnboardingModalProps) {
  const [draftTopics, setDraftTopics] = useState<
    Array<{
      id?: string
      name: string
      description: string
      enabled: boolean
      weight: number
    }>
  >(
    topics.map((t) => ({
      id: t.id,
      name: t.name,
      description: t.description,
      enabled: t.enabled,
      weight: t.weight,
    }))
  )
  const [customName, setCustomName] = useState('')
  const [customDesc, setCustomDesc] = useState('')
  const [antiText, setAntiText] = useState(antiInterestsText)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [customNotice, setCustomNotice] = useState<string | null>(null)

  const mergeDraftTopic = (
    list: typeof draftTopics,
    rawName: string,
    rawDesc: string
  ): { next: typeof draftTopics; existingName: string | null } => {
    const cleanName = rawName.trim()
    if (!cleanName) return { next: list, existingName: null }
    const cleanDesc = rawDesc.trim() || cleanName
    const key = cleanName.toLowerCase()
    const existingIdx = list.findIndex(
      (t) => t.name.trim().toLowerCase() === key
    )
    if (existingIdx >= 0) {
      const existingName = list[existingIdx].name
      return {
        existingName,
        next: list.map((t, i) =>
          i === existingIdx
            ? {
                ...t,
                description: rawDesc.trim() ? cleanDesc : t.description,
                enabled: true,
              }
            : t
        ),
      }
    }
    return {
      existingName: null,
      next: [
        ...list,
        {
          id: undefined,
          name: cleanName,
          description: cleanDesc,
          enabled: true,
          weight: TOPIC_WEIGHT.default,
        },
      ],
    }
  }

  const toggleTopic = (idx: number) => {
    setSubmitError(null)
    setCustomNotice(null)
    setDraftTopics((prev) =>
      prev.map((t, i) => (i === idx ? { ...t, enabled: !t.enabled } : t))
    )
  }

  const addCustom = () => {
    const clean = customName.trim()
    if (clean.length < TOPIC_NAME_MIN_LENGTH) {
      if (clean.length > 0) {
        setSubmitError(
          `Topic name must be at least ${TOPIC_NAME_MIN_LENGTH} characters.`
        )
      }
      return
    }
    setSubmitError(null)
    const { next, existingName } = mergeDraftTopic(draftTopics, clean, customDesc)
    setDraftTopics(next)
    setCustomNotice(
      existingName ? `“${existingName}” is already in your list — enabled.` : null
    )
    setCustomName('')
    setCustomDesc('')
  }

  const handleFinish = async (e: React.FormEvent) => {
    e.preventDefault()
    if (submitting) return
    const pendingName = customName.trim()
    if (pendingName.length > 0 && pendingName.length < TOPIC_NAME_MIN_LENGTH) {
      setSubmitError(
        `Topic name must be at least ${TOPIC_NAME_MIN_LENGTH} characters.`
      )
      return
    }
    const finalTopics = pendingName
      ? mergeDraftTopic(draftTopics, pendingName, customDesc).next
      : draftTopics

    if (!finalTopics.some((t) => t.enabled)) {
      setSubmitError('Select or add at least one interest topic to continue.')
      return
    }

    if (pendingName) {
      setDraftTopics(finalTopics)
      setCustomName('')
      setCustomDesc('')
    }

    setSubmitting(true)
    setSubmitError(null)
    setCustomNotice(null)
    try {
      await onComplete({
        antiInterestsText: antiText,
        topics: finalTopics,
      })
    } catch (err) {
      setSubmitError(
        err instanceof Error ? err.message : 'Could not complete onboarding'
      )
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="modal-backdrop">
      <div
        id="onboarding-modal"
        className="modal-sheet"
        role="dialog"
        aria-labelledby="onboarding-heading"
      >
        <div className="field-label" style={{ marginBottom: 6 }}>
          Welcome to Wirecut
        </div>
        <h2
          id="onboarding-heading"
          style={{
            fontFamily: 'var(--font-serif)',
            fontSize: '1.65rem',
            fontWeight: 500,
            margin: '0 0 6px',
          }}
        >
          Shape your personal stream
        </h2>
        <p
          style={{
            margin: '0 0 16px',
            fontSize: '0.88rem',
            color: 'var(--ink-secondary)',
          }}
        >
          Confirm your starter domains (or add custom interests). Wirecut
          pulls from clean RSS, Hacker News, Lobsters, Reddit, GitHub,
          Bluesky, and ArXiv feeds on a trial &amp; auto-decay basis.
        </p>

        <form onSubmit={handleFinish} className="form-grid">
          <div>
            <span className="field-label">Active Interest Domains</span>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {draftTopics.map((t, idx) => (
                <label
                  key={t.id ?? `draft-${idx}-${t.name.toLowerCase()}`}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 10,
                    padding: '8px 12px',
                    borderRadius: 8,
                    border: '1px solid var(--border-subtle)',
                    background: t.enabled
                      ? 'var(--bg-canvas)'
                      : 'var(--bg-elevated)',
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={t.enabled}
                    onChange={() => toggleTopic(idx)}
                    style={{ marginTop: 3 }}
                  />
                  <div>
                    <div style={{ fontWeight: 600, fontSize: '0.88rem' }}>
                      {t.name}
                    </div>
                    <div
                      style={{
                        fontSize: '0.79rem',
                        color: 'var(--ink-secondary)',
                      }}
                    >
                      {t.description}
                    </div>
                  </div>
                </label>
              ))}
            </div>
          </div>

          <div
            style={{
              padding: '12px 14px',
              borderRadius: 8,
              background: 'var(--bg-elevated)',
            }}
          >
            <span className="field-label">
              Optional: Add another specific interest
            </span>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.25fr) auto',
                gap: 8,
              }}
            >
              <input
                className="text-input"
                placeholder="e.g. Zig & Compilers"
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
              />
              <input
                className="text-input"
                placeholder="Keywords or focus description"
                value={customDesc}
                onChange={(e) => setCustomDesc(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-sm"
                onClick={addCustom}
              >
                Add
              </button>
            </div>
            {customNotice && (
              <div
                style={{
                  marginTop: 6,
                  fontSize: '0.78rem',
                  color: 'var(--ink-secondary)',
                }}
              >
                {customNotice}
              </div>
            )}
          </div>

          <div>
            <label htmlFor="onboarding-anti-input" className="field-label">
              What do you never want in your feed?
            </label>
            <textarea
              id="onboarding-anti-input"
              className="text-area"
              style={{ minHeight: 62 }}
              value={antiText}
              onChange={(e) => setAntiText(e.target.value)}
            />
          </div>

          {submitError && (
            <div style={{ fontSize: '0.82rem', color: 'var(--signal-danger)' }}>
              {submitError}
            </div>
          )}

          <div
            style={{
              display: 'flex',
              justifyContent: 'flex-end',
              gap: 10,
              marginTop: 6,
            }}
          >
            <button
              id="onboarding-complete-btn"
              type="submit"
              className="btn btn-primary"
              disabled={submitting}
            >
              <Sparkles size={15} />
              <span>
                {submitting ? 'Personalizing…' : 'Launch My Wirecut'}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

interface SettingsModalProps {
  profile: UserProfile
  feedToken?: string | null
  onClose: () => void
  onSave: (patch: Partial<UserProfile>) => Promise<void>
}

export function SettingsModal({
  profile,
  feedToken,
  onClose,
  onSave,
}: SettingsModalProps) {
  const [embProvider, setEmbProvider] = useState<EmbeddingProviderType>(
    profile.embeddingConfig?.provider || 'local'
  )
  const [embModel, setEmbModel] = useState(
    profile.embeddingConfig?.model || DEFAULT_LOCAL_EMBEDDING_MODEL
  )
  const [savedModels, setSavedModels] = useState<string[]>(
    profile.embeddingConfig?.savedModels ?? []
  )
  const [customModelInput, setCustomModelInput] = useState('')
  const [verifyingModel, setVerifyingModel] = useState(false)
  const [verifyFeedback, setVerifyFeedback] = useState<{
    kind: 'ok' | 'err'
    text: string
  } | null>(null)

  const [crossEncoderModel, setCrossEncoderModel] = useState(
    profile.embeddingConfig?.crossEncoderModel || DEFAULT_CROSS_ENCODER_MODEL
  )
  const [savedCEModels, setSavedCEModels] = useState<string[]>(
    profile.embeddingConfig?.savedCrossEncoderModels ?? []
  )
  const [customCEInput, setCustomCEInput] = useState('')
  const [verifyingCE, setVerifyingCE] = useState(false)
  const [ceVerifyFeedback, setCeVerifyFeedback] = useState<{
    kind: 'ok' | 'err'
    text: string
  } | null>(null)

  const [embApiKey, setEmbApiKey] = useState(
    profile.embeddingConfig?.apiKey || ''
  )
  const [embBaseUrl, setEmbBaseUrl] = useState(
    profile.embeddingConfig?.baseUrl || ''
  )
  const [embTextStrategy, setEmbTextStrategy] = useState<EmbeddingTextStrategy>(
    profile.embeddingConfig?.textStrategy === 'rich' ? 'rich' : 'concise'
  )

  const [llmProvider, setLlmProvider] = useState<LlmProviderType>(
    profile.llmConfig?.provider || 'none'
  )
  const [llmModel, setLlmModel] = useState(profile.llmConfig?.model || '')
  const [llmApiKey, setLlmApiKey] = useState(profile.llmConfig?.apiKey || '')
  const [llmBaseUrl, setLlmBaseUrl] = useState(profile.llmConfig?.baseUrl || '')
  const [llmWebSearch, setLlmWebSearch] = useState(
    profile.llmConfig?.webSearchEnabled !== false
  )

  const [syncMinutes, setSyncMinutes] = useState(
    profile.briefingSchedule?.syncIntervalMinutes || SYNC_INTERVAL_MINUTES.default
  )
  const [diversityMode, setDiversityMode] = useState<DiversityMode>(
    profile.uiPrefs?.diversityMode || 'balanced'
  )
  const [explorationMode, setExplorationMode] = useState<ExplorationMode>(
    profile.uiPrefs?.explorationMode || 'low'
  )
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [rankingModel, setRankingModel] = useState<RankingModelState | null>(
    null
  )
  const [resettingModel, setResettingModel] = useState(false)

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  useEffect(() => {
    void api
      .fetchRankingModel()
      .then((res) => setRankingModel(res.rankingModel))
      .catch(() => {
        // non-fatal
      })
  }, [])

  const handleResetRankingModel = async () => {
    setResettingModel(true)
    setSaveError(null)
    try {
      const res = await api.resetRankingModel()
      setRankingModel(res.rankingModel)
    } catch (err) {
      setSaveError(
        err instanceof Error ? err.message : 'Could not reset ranking model'
      )
    } finally {
      setResettingModel(false)
    }
  }

  const handleEmbProviderSelect = (next: EmbeddingProviderType) => {
    setEmbProvider(next)
    if (next === 'local') setEmbModel(DEFAULT_EMBEDDING_MODELS.local)
    if (next === 'openrouter') {
      setEmbModel(DEFAULT_EMBEDDING_MODELS.openrouter)
      if (!embBaseUrl) setEmbBaseUrl(OPENROUTER_BASE_URL)
    }
    if (next === 'ollama') {
      setEmbModel(DEFAULT_EMBEDDING_MODELS.ollama)
      if (!embBaseUrl) setEmbBaseUrl(OLLAMA_DEFAULT_BASE_URL)
    }
  }

  const handleLlmProviderSelect = (next: LlmProviderType) => {
    setLlmProvider(next)
    if (next === 'openrouter') {
      setLlmModel(DEFAULT_LLM_MODELS.openrouter)
      setLlmBaseUrl(OPENROUTER_BASE_URL)
      setLlmWebSearch(true)
    } else if (next === 'perplexity') {
      setLlmModel(DEFAULT_LLM_MODELS.perplexity)
      setLlmBaseUrl(PERPLEXITY_BASE_URL)
      setLlmWebSearch(true)
    } else if (next === 'gemini') {
      setLlmModel(DEFAULT_LLM_MODELS.gemini)
      setLlmBaseUrl('')
      setLlmWebSearch(true)
    } else if (next === 'openai') {
      setLlmModel(DEFAULT_LLM_MODELS.openai)
      setLlmBaseUrl('')
      setLlmWebSearch(true)
    } else if (next === 'anthropic') {
      setLlmModel(DEFAULT_LLM_MODELS.anthropic)
      setLlmBaseUrl('')
      setLlmWebSearch(true)
    } else if (next === 'ollama') {
      setLlmModel(DEFAULT_LLM_MODELS.ollama)
      setLlmBaseUrl(OLLAMA_DEFAULT_BASE_URL)
      setLlmWebSearch(false)
    } else if (next === 'cheaperinference') {
      setLlmModel(DEFAULT_LLM_MODELS.cheaperinference)
      setLlmBaseUrl(CHEAPER_INFERENCE_BASE_URL)
      setLlmWebSearch(false)
    } else {
      setLlmModel('')
    }
  }

  const handleVerifyCustomModel = async () => {
    const candidate = customModelInput.trim()
    if (!candidate || verifyingModel) return
    setVerifyingModel(true)
    setVerifyFeedback(null)
    try {
      const res = await api.verifyEmbeddingModel(candidate, 'bi_encoder')
      const nextSaved = res.profile.embeddingConfig.savedModels ?? []
      setSavedModels(nextSaved)
      setEmbModel(res.model)
      setCustomModelInput('')
      setVerifyFeedback({
        kind: 'ok',
        text: `Verified ${res.model} (${res.dims}d, ${res.dtype}) — saved as an alternative option.`,
      })
    } catch (err) {
      setVerifyFeedback({
        kind: 'err',
        text:
          err instanceof Error
            ? err.message
            : 'Could not verify this model on Hugging Face.',
      })
    } finally {
      setVerifyingModel(false)
    }
  }

  const handleVerifyCustomCE = async () => {
    const candidate = customCEInput.trim()
    if (!candidate || verifyingCE) return
    setVerifyingCE(true)
    setCeVerifyFeedback(null)
    try {
      const res = await api.verifyEmbeddingModel(candidate, 'cross_encoder')
      const nextSaved = res.profile.embeddingConfig.savedCrossEncoderModels ?? []
      setSavedCEModels(nextSaved)
      setCrossEncoderModel(res.model)
      setCustomCEInput('')
      setCeVerifyFeedback({
        kind: 'ok',
        text: `Verified ${res.model} (${res.dtype}) — saved as an alternative reranker.`,
      })
    } catch (err) {
      setCeVerifyFeedback({
        kind: 'err',
        text:
          err instanceof Error
            ? err.message
            : 'Could not verify this Cross-Encoder on Hugging Face.',
      })
    } finally {
      setVerifyingCE(false)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setSaving(true)
    setSaveError(null)
    try {
      await onSave({
        llmConfig: {
          provider: llmProvider,
          model: llmModel.trim(),
          apiKey: llmApiKey.trim(),
          baseUrl: llmBaseUrl.trim() || undefined,
          webSearchEnabled: llmWebSearch,
        },
        embeddingConfig: {
          provider: embProvider,
          model: embModel.trim(),
          apiKey: embApiKey.trim(),
          baseUrl: embBaseUrl.trim(),
          textStrategy: embTextStrategy,
          savedModels,
          crossEncoderModel: crossEncoderModel.trim() || DEFAULT_CROSS_ENCODER_MODEL,
          savedCrossEncoderModels: savedCEModels,
        },
        briefingSchedule: {
          ...profile.briefingSchedule,
          syncIntervalMinutes: Math.max(
            SYNC_INTERVAL_MINUTES.min,
            Math.min(
              SYNC_INTERVAL_MINUTES.max,
              Number(syncMinutes) || SYNC_INTERVAL_MINUTES.default
            )
          ),
        },
        uiPrefs: {
          ...profile.uiPrefs,
          diversityMode,
          explorationMode,
        },
      })
      onClose()
    } catch (err) {
      setSaveError(
        err instanceof Error ? err.message : 'Could not save settings'
      )
    } finally {
      setSaving(false)
    }
  }

  const feedHref = feedToken
    ? `/feed.xml?token=${encodeURIComponent(feedToken)}`
    : '/feed.xml'

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        id="settings-modal"
        className="modal-sheet"
        onClick={(e) => e.stopPropagation()}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 16,
          }}
        >
          <h2
            style={{
              fontFamily: 'var(--font-serif)',
              fontSize: '1.5rem',
              margin: 0,
            }}
          >
            Engine &amp; Syndication Settings
          </h2>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="form-grid">
          {rankingModel && (
            <div
              className="panel-card"
              style={{ padding: '14px 16px', marginBottom: 4 }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  marginBottom: 6,
                }}
              >
                <span className="field-label label-with-help" style={{ margin: 0 }}>
                  <span>Ranking Brain (Learned Weights &amp; Cross-Encoder)</span>
                  <HelpTip label="About Ranking Brain">
                    Trained strictly on explicit feedback (upvotes, bookmarks, downvotes). Opens and scrolled-past impressions never alter learned weights.
                  </HelpTip>
                </span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={resettingModel}
                  onClick={() => void handleResetRankingModel()}
                  title="Reset learned weights back to clean priors"
                >
                  <RotateCcw size={12} />
                  <span>{resettingModel ? 'Resetting…' : 'Reset'}</span>
                </button>
              </div>
              <p
                style={{
                  margin: '0 0 12px',
                  fontSize: '0.78rem',
                  color: 'var(--ink-muted)',
                }}
              >
                {rankingModel.positiveSamples} upvotes/saves ·{' '}
                {rankingModel.negativeSamples} downvotes ·{' '}
                {rankingModel.crossEncoderCachedCount} Cross-Encoder pairs
                {(rankingModel.interestClusterCount ?? 0) > 0
                  ? ` · ${rankingModel.interestClusterCount} interest ${
                      rankingModel.interestClusterCount === 1
                        ? 'cluster'
                        : 'clusters'
                    }`
                  : ''}
              </p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                {(() => {
                  const maxAbsWeight = Math.max(
                    1,
                    ...FEATURE_KEYS.map((k) =>
                      Math.abs(rankingModel.weights[k] ?? 0)
                    )
                  )
                  return FEATURE_KEYS.map((key) => {
                    const meta = RANKING_FEATURE_META[key]
                    const val = rankingModel.weights[key] ?? 0
                    const pct = Math.min(
                      100,
                      Math.round((Math.abs(val) / maxAbsWeight) * 100)
                    )
                    const isNeg = val < 0
                    return (
                      <div
                        key={key}
                        style={{
                          display: 'grid',
                          gridTemplateColumns: '180px 1fr 44px',
                          alignItems: 'center',
                          gap: 10,
                          fontSize: '0.78rem',
                        }}
                      >
                        <span
                          className="label-with-help"
                          style={{ color: 'var(--ink-secondary)' }}
                        >
                          <span>{meta.label}</span>
                          <HelpTip label={`About ${meta.label}`}>
                            <strong>Measures:</strong> {meta.measures}{' '}
                            <strong>Watch out:</strong> {meta.blindSpot}
                          </HelpTip>
                        </span>
                        <div
                          style={{
                            height: 6,
                            borderRadius: 999,
                            background: 'var(--bg-subtle)',
                            overflow: 'hidden',
                          }}
                        >
                          <div
                            style={{
                              width: `${pct}%`,
                              height: '100%',
                              borderRadius: 999,
                              background: isNeg
                                ? 'var(--signal-danger)'
                                : 'var(--ink-secondary)',
                              opacity: 0.72,
                            }}
                          />
                        </div>
                        <span
                          style={{
                            textAlign: 'right',
                            fontFamily: 'var(--font-mono)',
                            color: 'var(--ink-muted)',
                          }}
                        >
                          {val >= 0 ? `+${val.toFixed(2)}` : val.toFixed(2)}
                        </span>
                      </div>
                    )
                  })
                })()}
              </div>
              <div
                style={{
                  marginTop: 14,
                  paddingTop: 12,
                  borderTop: '1px solid var(--border-subtle)',
                }}
              >
                <div
                  className="field-label"
                  style={{ marginBottom: 8, fontSize: '0.76rem' }}
                >
                  What Each Signal Pill Measures (and Its Selection Bias)
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {SIGNAL_GUIDE_ORDER.map((kind) => {
                    const def = SIGNAL_DEFINITIONS[kind]
                    return (
                      <div
                        key={kind}
                        style={{
                          fontSize: '0.75rem',
                          lineHeight: 1.4,
                          color: 'var(--ink-secondary)',
                        }}
                      >
                        <span
                          className={`signal-pill signal-pill--${kind}`}
                          style={{ marginRight: 6 }}
                        >
                          {def.shortLabel}
                        </span>
                        <span>{def.measures}</span>{' '}
                        <span style={{ color: 'var(--ink-muted)' }}>
                          Bias: {def.biasWarning}
                        </span>
                      </div>
                    )
                  })}
                </div>
              </div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  marginTop: 14,
                  paddingTop: 12,
                  borderTop: '1px solid var(--border-subtle)',
                }}
              >
                <div
                  className="label-with-help"
                  style={{
                    fontSize: '0.8rem',
                    fontWeight: 600,
                    color: 'var(--ink-primary)',
                  }}
                >
                  <span>Feed Diversity (Stage 3 MMR)</span>
                  <HelpTip label="About Feed Diversity">
                    Interleaves topics, sources, and semantic sub-themes across your Stream using pool-centered MMR.
                  </HelpTip>
                </div>
                <div
                  className="x-view-toggles"
                  role="group"
                  aria-label="Feed diversity mode"
                >
                  {(
                    [
                      ['off', 'Off'],
                      ['balanced', 'Balanced'],
                      ['high', 'High'],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={`x-toggle-btn ${
                        diversityMode === val ? 'active' : ''
                      }`}
                      onClick={() => setDiversityMode(val)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  marginTop: 12,
                  paddingTop: 12,
                  borderTop: '1px solid var(--border-subtle)',
                }}
              >
                <div
                  className="label-with-help"
                  style={{
                    fontSize: '0.8rem',
                    fontWeight: 600,
                    color: 'var(--ink-primary)',
                  }}
                >
                  <span>Exploration (Trial Sources &amp; Novelty)</span>
                  <HelpTip label="About Exploration">
                    Deterministic UCB1 &amp; relevance-gated slots so promising trial sources can earn votes without letting low-quality filler into your feed.
                  </HelpTip>
                </div>
                <div
                  className="x-view-toggles"
                  role="group"
                  aria-label="Exploration mode"
                >
                  {(
                    [
                      ['off', 'Off'],
                      ['low', 'Low'],
                      ['balanced', 'Balanced'],
                      ['high', 'High'],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={`x-toggle-btn ${
                        explorationMode === val ? 'active' : ''
                      }`}
                      onClick={() => setExplorationMode(val)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          <div className="panel-card" style={{ padding: '14px 16px', marginBottom: 4 }}>
            <span className="field-label label-with-help" style={{ marginBottom: 10 }}>
              <span>Web-Search Source Scout (Optional LLM API)</span>
              <HelpTip label="About Web-Search Source Scout">
                Used only on-demand when you click &ldquo;Scout Profound Sources&rdquo; (pennies per run, $0 during daily reading). Wirecut verifies every suggested feed live locally for liveness, cadence, word depth, and semantic fit.
              </HelpTip>
            </span>
            <div className="form-grid">
              <div>
                <label htmlFor="llm-provider-select" className="field-label">
                  Provider
                </label>
                <select
                  id="llm-provider-select"
                  className="select-input"
                  value={llmProvider}
                  onChange={(e) =>
                    handleLlmProviderSelect(e.target.value as LlmProviderType)
                  }
                >
                  <option value="none">Disabled (100% Local Wirecut)</option>
                  <option value="openrouter">
                    OpenRouter (:online Live Web Search — Recommended)
                  </option>
                  <option value="gemini">
                    Google Gemini API (Native Google Search Grounding)
                  </option>
                  <option value="perplexity">
                    Perplexity API (Sonar Live Web Search)
                  </option>
                  <option value="openai">
                    OpenAI API (Responses Web Search)
                  </option>
                  <option value="anthropic">
                    Anthropic Claude API (Web Search Tool)
                  </option>
                  <option value="ollama">
                    Local Ollama (No Web Search — Model Knowledge + Live Probe)
                  </option>
                  <option value="cheaperinference">
                    Custom OpenAI-Compatible Endpoint
                  </option>
                </select>
              </div>

              {llmProvider !== 'none' && llmProvider !== 'ollama' && (
                <div>
                  <label htmlFor="llm-apikey-input" className="field-label">
                    API Key (stored locally in your SQLite DB)
                  </label>
                  <input
                    id="llm-apikey-input"
                    type="password"
                    className="text-input"
                    placeholder={
                      llmProvider === 'openrouter'
                        ? 'sk-or-...'
                        : llmProvider === 'perplexity'
                        ? 'pplx-...'
                        : llmProvider === 'gemini'
                        ? 'AIza...'
                        : 'sk-...'
                    }
                    value={llmApiKey}
                    onChange={(e) => setLlmApiKey(e.target.value)}
                  />
                </div>
              )}

              {(llmProvider === 'openrouter' ||
                llmProvider === 'ollama' ||
                llmProvider === 'cheaperinference') && (
                <div>
                  <label htmlFor="llm-baseurl-input" className="field-label">
                    Base URL (optional)
                  </label>
                  <input
                    id="llm-baseurl-input"
                    className="text-input"
                    placeholder={
                      llmProvider === 'ollama'
                        ? OLLAMA_DEFAULT_BASE_URL
                        : OPENROUTER_BASE_URL
                    }
                    value={llmBaseUrl}
                    onChange={(e) => setLlmBaseUrl(e.target.value)}
                  />
                </div>
              )}

              {llmProvider !== 'none' && (
                <LlmModelSelector
                  idPrefix="llm-model"
                  provider={llmProvider}
                  value={llmModel}
                  onChange={setLlmModel}
                  apiKey={llmApiKey}
                  baseUrl={llmBaseUrl}
                  autoFetch={
                    llmProvider === 'ollama' ||
                    (llmProvider === profile.llmConfig.provider &&
                      Boolean(profile.llmConfig.apiKey?.trim()))
                  }
                />
              )}
            </div>

            {(llmProvider === 'openrouter' ||
              llmProvider === 'perplexity' ||
              llmProvider === 'gemini' ||
              llmProvider === 'openai' ||
              llmProvider === 'anthropic') && (
              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  marginTop: 10,
                  fontSize: '0.8rem',
                  color: 'var(--ink-secondary)',
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={llmWebSearch}
                  onChange={(e) => setLlmWebSearch(e.target.checked)}
                />
                <span>
                  Enable live web search grounding when scouting profound
                  sources
                </span>
              </label>
            )}
          </div>

          <div className="panel-card" style={{ padding: '14px 16px', marginBottom: 4 }}>
            <span className="field-label label-with-help" style={{ marginBottom: 10 }}>
              <span>Semantic Embedding Engine</span>
              <HelpTip label="About Semantic Embedding Engine">
                Powers the relevance gate and auto-discovery. Runs locally via quantized ONNX by default (zero API cost), or via OpenRouter / OpenAI-compatible APIs or local Ollama embeddings.
              </HelpTip>
            </span>
            <div className="form-grid">
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'minmax(170px, 0.85fr) minmax(0, 1.35fr)',
                  gap: 10,
                }}
              >
                <div>
                  <label htmlFor="emb-provider-select" className="field-label">
                    Embedding Provider
                  </label>
                  <select
                    id="emb-provider-select"
                    className="select-input"
                    value={
                      embProvider === 'cheaperinference' ||
                      embProvider === 'gemini' ||
                      embProvider === 'openai'
                        ? 'openrouter'
                        : embProvider
                    }
                    onChange={(e) =>
                      handleEmbProviderSelect(
                        e.target.value as EmbeddingProviderType
                      )
                    }
                  >
                    <option value="local">Local ONNX (Zero Key)</option>
                    <option value="openrouter">
                      OpenRouter / OpenAI-Compatible API
                    </option>
                    <option value="ollama">Local Ollama Embeddings</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="emb-model-input" className="field-label">
                    Embedding Model
                  </label>
                  {embProvider === 'local' ? (
                    <select
                      id="emb-model-input"
                      className="select-input"
                      value={embModel}
                      onChange={(e) => setEmbModel(e.target.value)}
                    >
                      <option value={DEFAULT_LOCAL_EMBEDDING_MODEL}>
                        {DEFAULT_LOCAL_EMBEDDING_MODEL} (Default)
                      </option>
                      {Array.from(
                        new Set([
                          ...savedModels,
                          ...(embModel && embModel !== DEFAULT_LOCAL_EMBEDDING_MODEL
                            ? [embModel]
                            : []),
                        ])
                      )
                        .filter((m) => m !== DEFAULT_LOCAL_EMBEDDING_MODEL)
                        .map((m) => (
                          <option key={m} value={m}>
                            {m} (Verified)
                          </option>
                        ))}
                    </select>
                  ) : (
                    <input
                      id="emb-model-input"
                      className="text-input"
                      placeholder="e.g., gemini-embedding-2 or qwen3-embedding-8b"
                      value={embModel}
                      onChange={(e) => setEmbModel(e.target.value)}
                    />
                  )}
                </div>
              </div>

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  paddingTop: 8,
                  borderTop: '1px solid var(--border-subtle)',
                }}
              >
                <div
                  className="label-with-help"
                  style={{
                    fontSize: '0.8rem',
                    fontWeight: 600,
                    color: 'var(--ink-primary)',
                  }}
                >
                  <span>Embedding Text Strategy</span>
                  <HelpTip label="When to use Concise vs Rich">
                    <strong>Concise</strong> (default): best for local ONNX &amp; smaller API models — embeds title + snippet so long prose doesn&apos;t dilute signal.
                    <br />
                    <br />
                    <strong>Rich</strong>: best for large long-context API models (e.g. <code>gemini-embedding-2</code>, <code>qwen3-embedding-8b</code>) — includes clean article body text to clarify vague titles.
                  </HelpTip>
                </div>
                <div
                  className="x-view-toggles"
                  role="group"
                  aria-label="Embedding text strategy"
                >
                  {(
                    [
                      ['concise', 'Concise'],
                      ['rich', 'Rich'],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={`x-toggle-btn ${
                        embTextStrategy === val ? 'active' : ''
                      }`}
                      onClick={() => setEmbTextStrategy(val)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {embProvider === 'local' && (
                <div>
                  <label htmlFor="custom-emb-model-input" className="field-label">
                    Add &amp; Verify Alternative Local ONNX Model
                  </label>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      id="custom-emb-model-input"
                      className="text-input"
                      placeholder="owner/model (e.g., Xenova/all-MiniLM-L6-v2)"
                      value={customModelInput}
                      onChange={(e) => {
                        setCustomModelInput(e.target.value)
                        if (verifyFeedback) setVerifyFeedback(null)
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          void handleVerifyCustomModel()
                        }
                      }}
                    />
                    <button
                      id="verify-emb-model-btn"
                      type="button"
                      className="btn btn-sm"
                      disabled={verifyingModel || !customModelInput.trim()}
                      onClick={() => void handleVerifyCustomModel()}
                      style={{ whiteSpace: 'nowrap' }}
                    >
                      {verifyingModel ? 'Verifying…' : 'Verify & Add'}
                    </button>
                  </div>
                  {verifyFeedback && (
                    <p
                      style={{
                        margin: '6px 0 0',
                        fontSize: '0.78rem',
                        color:
                          verifyFeedback.kind === 'ok'
                            ? 'var(--signal-positive)'
                            : 'var(--signal-danger)',
                      }}
                    >
                      {verifyFeedback.text}
                    </p>
                  )}
                </div>
              )}

              <div
                style={{
                  borderTop: '1px solid var(--border-subtle)',
                  paddingTop: 12,
                  marginTop: 4,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                }}
              >
                <div>
                  <label htmlFor="ce-model-select" className="field-label">
                    Stage 2 Cross-Encoder (Reranker &amp; Relevance Gate)
                  </label>
                  <select
                    id="ce-model-select"
                    className="select-input"
                    value={crossEncoderModel}
                    onChange={(e) => setCrossEncoderModel(e.target.value)}
                  >
                    <option value={DEFAULT_CROSS_ENCODER_MODEL}>
                      {DEFAULT_CROSS_ENCODER_MODEL} (Default)
                    </option>
                    {Array.from(
                      new Set([
                        ...savedCEModels,
                        ...(crossEncoderModel &&
                        crossEncoderModel !== DEFAULT_CROSS_ENCODER_MODEL
                          ? [crossEncoderModel]
                          : []),
                      ])
                    )
                      .filter((m) => m !== DEFAULT_CROSS_ENCODER_MODEL)
                      .map((m) => (
                        <option key={m} value={m}>
                          {m} (Verified)
                        </option>
                      ))}
                  </select>
                </div>

                <div>
                  <label htmlFor="custom-ce-model-input" className="field-label">
                    Add &amp; Verify Alternative Cross-Encoder
                  </label>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      id="custom-ce-model-input"
                      className="text-input"
                      placeholder="owner/model (e.g., Xenova/bge-reranker-base)"
                      value={customCEInput}
                      onChange={(e) => {
                        setCustomCEInput(e.target.value)
                        if (ceVerifyFeedback) setCeVerifyFeedback(null)
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          void handleVerifyCustomCE()
                        }
                      }}
                    />
                    <button
                      id="verify-ce-model-btn"
                      type="button"
                      className="btn btn-sm"
                      disabled={verifyingCE || !customCEInput.trim()}
                      onClick={() => void handleVerifyCustomCE()}
                      style={{ whiteSpace: 'nowrap' }}
                    >
                      {verifyingCE ? 'Verifying…' : 'Verify & Add'}
                    </button>
                  </div>
                  {ceVerifyFeedback && (
                    <p
                      style={{
                        margin: '6px 0 0',
                        fontSize: '0.78rem',
                        color:
                          ceVerifyFeedback.kind === 'ok'
                            ? 'var(--signal-positive)'
                            : 'var(--signal-danger)',
                      }}
                    >
                      {ceVerifyFeedback.text}
                    </p>
                  )}
                </div>
              </div>
              {embProvider !== 'local' && (
                <div>
                  <label htmlFor="emb-baseurl-input" className="field-label">
                    API Base URL
                  </label>
                  <input
                    id="emb-baseurl-input"
                    className="text-input"
                    placeholder={
                      embProvider === 'ollama'
                        ? OLLAMA_DEFAULT_BASE_URL
                        : OPENROUTER_BASE_URL
                    }
                    value={embBaseUrl}
                    onChange={(e) => setEmbBaseUrl(e.target.value)}
                  />
                </div>
              )}
              {(embProvider === 'openrouter' ||
                embProvider === 'cheaperinference' ||
                embProvider === 'gemini' ||
                embProvider === 'openai') && (
                <div>
                  <label htmlFor="emb-apikey-input" className="field-label">
                    Embedding API Key (stored locally in your SQLite DB)
                  </label>
                  <input
                    id="emb-apikey-input"
                    type="password"
                    className="text-input"
                    placeholder="sk-or-... (or leave blank to use EMBEDDING_API_KEY env)"
                    value={embApiKey}
                    onChange={(e) => setEmbApiKey(e.target.value)}
                  />
                </div>
              )}
            </div>
          </div>

          <div>
            <label htmlFor="sync-interval-input" className="field-label">
              Background Poll Interval (minutes)
            </label>
            <input
              id="sync-interval-input"
              type="number"
              min={SYNC_INTERVAL_MINUTES.min}
              max={SYNC_INTERVAL_MINUTES.max}
              className="text-input"
              value={syncMinutes}
              onChange={(e) => setSyncMinutes(Number(e.target.value))}
            />
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '10px 14px',
              borderRadius: 8,
              background: 'var(--bg-elevated)',
              fontSize: '0.83rem',
            }}
          >
            <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Rss size={15} />
              <span>Personal RSS Syndication Feed:</span>
            </span>
            <a
              href={feedHref}
              target="_blank"
              rel="noopener noreferrer"
              style={{ fontFamily: 'var(--font-mono)' }}
            >
              {feedToken ? '/feed.xml?token=… ↗' : '/feed.xml ↗'}
            </a>
          </div>

          {saveError && (
            <div style={{ fontSize: '0.82rem', color: 'var(--signal-danger)' }}>
              {saveError}
            </div>
          )}

          <div
            style={{
              display: 'flex',
              justifyContent: 'flex-end',
              gap: 8,
              marginTop: 4,
            }}
          >
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button
              id="save-settings-btn"
              type="submit"
              className="btn btn-primary"
              disabled={saving}
            >
              {saving ? 'Saving…' : 'Save Settings'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
