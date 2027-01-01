import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Globe,
  RefreshCw,
  Settings,
  Sparkles,
  X,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { API_KEY_MIN_LENGTH } from '@shared/constants.ts'
import type {
  ScoutApplyItem,
  ScoutCandidateResult,
  ScoutDepth,
  ScoutRunResponse,
  Source,
  SourceEpistemicRole,
  Topic,
  UserProfile,
} from '@shared/types.ts'
import { api } from '../api.ts'
import { LlmModelSelector } from './LlmModelSelector.tsx'

const AUTO_MUTE_MIN_CLEAN_SOURCES = 3
const PREVIEW_URL_MAX_CHARS = 44
const PREVIEW_TITLES_MAX = 2
const PREVIEW_FIREHOSES_MAX = 3

const ROLE_META: Record<
  SourceEpistemicRole,
  { label: string; color: string }
> = {
  primary_practitioner: {
    label: 'Primary Practitioner',
    color: 'var(--accent-primary)',
  },
  research_frontier: {
    label: 'Research Frontier',
    color: '#7c3aed',
  },
  skeptic_contrarian: {
    label: 'Skeptic / Contrarian',
    color: '#d97706',
  },
  artifact_stream: {
    label: 'Artifact / Stream',
    color: '#0891b2',
  },
}

function isLlmReady(profile: UserProfile): boolean {
  const cfg = profile.llmConfig
  if (!cfg || cfg.provider === 'none') return false
  if (cfg.provider === 'ollama') return true
  return Boolean(cfg.apiKey && cfg.apiKey.trim().length >= API_KEY_MIN_LENGTH)
}

interface SourceScoutModalProps {
  profile: UserProfile
  topics: Topic[]
  initialTopicId?: string | null
  initialSteeringNote?: string
  onClose: () => void
  onOpenSettings: () => void
  onProfileUpdated?: (profile: UserProfile) => void
  onSourcesApplied: (
    sources: Source[],
    meta: { addedCount: number; mutedCount: number }
  ) => void
}

export function SourceScoutModal({
  profile,
  topics,
  initialTopicId = null,
  initialSteeringNote = '',
  onClose,
  onOpenSettings,
  onProfileUpdated,
  onSourcesApplied,
}: SourceScoutModalProps) {
  const enabledTopics = topics.filter((t) => t.enabled)
  const [targetTopicId, setTargetTopicId] = useState<string>(
    initialTopicId ?? ''
  )
  const [depth, setDepth] = useState<ScoutDepth>('deep')
  const [modelOverride, setModelOverride] = useState<string | null>(null)
  const [savingDefaultModel, setSavingDefaultModel] = useState(false)
  const [includeTasteHistory, setIncludeTasteHistory] = useState(true)
  const [steeringNote, setSteeringNote] = useState(initialSteeringNote)
  const [running, setRunning] = useState(false)
  const [applying, setApplying] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<ScoutRunResponse | null>(null)

  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({})
  const [scopeOverrides, setScopeOverrides] = useState<
    Record<string, 'topic' | 'global'>
  >({})
  const [subscribeStatus, setSubscribeStatus] = useState<
    'active' | 'trial' | 'pinned'
  >('active')
  const [muteFirehoses, setMuteFirehoses] = useState(true)
  const [showDiscarded, setShowDiscarded] = useState(false)

  const llmConfigured = isLlmReady(profile)
  const savedModel = (profile.llmConfig.model ?? '').trim()
  const scoutModel = modelOverride ?? (profile.llmConfig.model ?? '')
  const modelModified =
    scoutModel.trim().length > 0 && scoutModel.trim() !== savedModel

  const handleSaveDefaultModel = async () => {
    const trimmed = scoutModel.trim()
    if (!trimmed || savingDefaultModel) return
    setSavingDefaultModel(true)
    setError(null)
    try {
      const res = await api.updateProfile({
        llmConfig: {
          ...profile.llmConfig,
          model: trimmed,
        },
      })
      setModelOverride(null)
      onProfileUpdated?.(res.profile)
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Could not save default model.'
      )
    } finally {
      setSavingDefaultModel(false)
    }
  }

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !running && !applying) {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [applying, onClose, running])

  const handleRunScout = async (e?: React.FormEvent) => {
    e?.preventDefault()
    if (!llmConfigured || running) return
    setRunning(true)
    setError(null)
    setResult(null)
    try {
      const res = await api.scoutSources({
        topicId: targetTopicId || null,
        depth,
        includeTasteHistory,
        steeringNote: steeringNote.trim() || undefined,
        model: scoutModel.trim() || undefined,
      })
      setResult(res)
      const initSelected: Record<string, boolean> = {}
      const initScopes: Record<string, 'topic' | 'global'> = {}
      for (const c of res.verified) {
        initSelected[c.id] = !c.antiInterestWarning
        initScopes[c.id] = c.recommendedScope
      }
      setSelectedIds(initSelected)
      setScopeOverrides(initScopes)
      setMuteFirehoses(
        res.verified.filter((c) => !c.antiInterestWarning).length >=
          AUTO_MUTE_MIN_CLEAN_SOURCES &&
          res.broadFirehoses.length > 0
      )
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Web-search source scouting failed.'
      )
    } finally {
      setRunning(false)
    }
  }

  const selectedCandidates: ScoutCandidateResult[] = result
    ? result.verified.filter((c) => selectedIds[c.id])
    : []

  const handleApply = async () => {
    if (!result || selectedCandidates.length === 0 || applying) return
    setApplying(true)
    setError(null)
    try {
      const nowIso = new Date().toISOString()
      const sourcesPayload: ScoutApplyItem[] = selectedCandidates.map((c) => {
        const chosenScope = scopeOverrides[c.id] ?? c.recommendedScope
        const resolvedTopicId =
          chosenScope === 'global'
            ? null
            : (c.recommendedTopicId ?? (targetTopicId || null))
        return {
          connectorType: c.connectorType,
          name: c.name,
          urlOrQuery: c.urlOrQuery,
          siteUrl: c.siteUrl,
          topicId: resolvedTopicId,
          status: subscribeStatus,
          scoutMeta: {
            epistemicRole: c.epistemicRole,
            rationale: c.rationale,
            blindspotCovered: c.blindspotCovered,
            knownBias: c.knownBias,
            verifiedPostsPerMonth: c.verifiedPostsPerMonth ?? null,
            verifiedAvgWords: c.verifiedAvgWords ?? null,
            scoutedForTopics: result.contextSummary.topicNames,
            scoutedAt: nowIso,
          },
        }
      })

      const muteSourceIds =
        muteFirehoses && result.broadFirehoses.length > 0
          ? result.broadFirehoses.map((f) => f.sourceId)
          : []

      const applied = await api.applyScoutedSources({
        sources: sourcesPayload,
        muteSourceIds,
      })
      onSourcesApplied(applied.sources, {
        addedCount: applied.addedCount,
        mutedCount: applied.mutedCount,
      })
      onClose()
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Could not add scouted sources.'
      )
    } finally {
      setApplying(false)
    }
  }

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Scout Profound Sources"
      onClick={(e) => {
        if (e.target === e.currentTarget && !running && !applying) onClose()
      }}
    >
      <div
        className="modal-card"
        style={{
          maxWidth: 780,
          width: '94vw',
          maxHeight: '88vh',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            marginBottom: 12,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Globe size={18} />
            <h2 style={{ margin: 0, fontSize: '1.08rem' }}>
              Scout Profound Sources (Live Web Search)
            </h2>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={running || applying}
            onClick={onClose}
            aria-label="Close scout modal"
          >
            <X size={16} />
          </button>
        </div>

        <div style={{ overflowY: 'auto', flex: 1, paddingRight: 2 }}>
          {!llmConfigured ? (
            <div
              className="panel-card"
              style={{
                padding: '16px 18px',
                borderColor: 'var(--accent-primary)',
                marginBottom: 12,
              }}
            >
              <div style={{ fontWeight: 600, marginBottom: 6 }}>
                Connect a Web-Search LLM API Key to Scout Sources
              </div>
              <p
                style={{
                  margin: '0 0 12px',
                  fontSize: '0.84rem',
                  color: 'var(--ink-secondary)',
                  lineHeight: 1.5,
                }}
              >
                Wirecut uses a search-enabled LLM (such as{' '}
                <strong>OpenRouter :online</strong>,{' '}
                <strong>Gemini with Google Search</strong>, or{' '}
                <strong>Perplexity Sonar</strong>) only on-demand to discover
                high-signal primary writers, labs, critics, and feeds — then
                verifies every feed locally for liveness, cadence, and depth.
                Daily reading stays 100% local and $0.
              </p>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  onClose()
                  onOpenSettings()
                }}
              >
                <Settings size={14} />
                <span>Open Settings to Configure API Key</span>
              </button>
            </div>
          ) : (
            <form
              onSubmit={(e) => void handleRunScout(e)}
              className="panel-card"
              style={{ padding: '14px 16px', marginBottom: 14 }}
            >
              <div className="form-grid">
                <div>
                  <label htmlFor="scout-topic-select" className="field-label">
                    Scope
                  </label>
                  <select
                    id="scout-topic-select"
                    className="select-input"
                    value={targetTopicId}
                    disabled={running}
                    onChange={(e) => setTargetTopicId(e.target.value)}
                  >
                    <option value="">
                      All Enabled Topics ({enabledTopics.length}) — Whole Profile
                    </option>
                    {enabledTopics.map((t) => (
                      <option key={t.id} value={t.id}>
                        Topic: {t.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <span className="field-label">Search Depth</span>
                  <div className="x-view-toggles" role="group">
                    <button
                      type="button"
                      className={`x-toggle-btn ${depth === 'deep' ? 'active' : ''}`}
                      disabled={running}
                      onClick={() => setDepth('deep')}
                      title="2-pass live search: maps field blindspots first, then expands peer citations & blogrolls"
                    >
                      Deep (2-Pass)
                    </button>
                    <button
                      type="button"
                      className={`x-toggle-btn ${depth === 'fast' ? 'active' : ''}`}
                      disabled={running}
                      onClick={() => setDepth('fast')}
                      title="1-pass live search across all 4 epistemic roles"
                    >
                      Fast (1-Pass)
                    </button>
                  </div>
                </div>
              </div>

              <div style={{ marginTop: 10 }}>
                <LlmModelSelector
                  idPrefix="scout-model"
                  provider={profile.llmConfig.provider}
                  value={scoutModel}
                  onChange={setModelOverride}
                  disabled={running}
                  label={`Model (${profile.llmConfig.provider})`}
                  autoFetch={true}
                  headerAction={
                    <>
                      {modelModified && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          disabled={running || savingDefaultModel}
                          onClick={() => void handleSaveDefaultModel()}
                          style={{ padding: '2px 8px', fontSize: '0.73rem' }}
                          title="Save this model as your default in Settings"
                        >
                          {savingDefaultModel ? 'Saving…' : 'Save as default'}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={running}
                        onClick={() => {
                          onClose()
                          onOpenSettings()
                        }}
                        style={{ padding: '2px 8px', fontSize: '0.73rem' }}
                        title="Change LLM provider or API key in Settings"
                      >
                        <Settings size={11} />
                        <span>Provider / Key</span>
                      </button>
                    </>
                  }
                />
              </div>

              <div style={{ marginTop: 10 }}>
                <label htmlFor="scout-steering-input" className="field-label">
                  Optional Steering Note
                </label>
                <input
                  id="scout-steering-input"
                  className="text-input"
                  disabled={running}
                  placeholder="e.g., more independent systems researchers & skeptical benchmarks, fewer vendor blogs"
                  value={steeringNote}
                  onChange={(e) => setSteeringNote(e.target.value)}
                />
              </div>

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 10,
                  marginTop: 12,
                }}
              >
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 8,
                    fontSize: '0.8rem',
                    color: 'var(--ink-secondary)',
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={includeTasteHistory}
                    disabled={running}
                    onChange={(e) => setIncludeTasteHistory(e.target.checked)}
                  />
                  <span>
                    Include my recent upvotes/saves &amp; downvotes to calibrate
                    intellectual altitude
                  </span>
                </label>

                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  disabled={running || enabledTopics.length === 0}
                >
                  {running ? (
                    <RefreshCw size={14} className="spin" />
                  ) : (
                    <Sparkles size={14} />
                  )}
                  <span>
                    {running
                      ? 'Searching & Verifying Live Feeds…'
                      : result
                      ? 'Re-Scout Sources'
                      : 'Scout Profound Sources'}
                  </span>
                </button>
              </div>
            </form>
          )}

          {error && (
            <div
              className="panel-card"
              style={{
                padding: '10px 14px',
                marginBottom: 12,
                borderColor: 'var(--signal-danger)',
                color: 'var(--signal-danger)',
                fontSize: '0.83rem',
              }}
            >
              {error}
            </div>
          )}

          {result && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div
                className="panel-card"
                style={{
                  padding: '12px 14px',
                  background: 'var(--bg-elevated)',
                  fontSize: '0.82rem',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: 8,
                    marginBottom: 6,
                  }}
                >
                  <span style={{ fontWeight: 600 }}>
                    {result.usedWebSearch
                      ? `Live Web Search (${result.provider} · ${result.model})`
                      : `Model Knowledge + Live Feed Probe (${result.provider} · ${result.model})`}
                  </span>
                  <span
                    style={{
                      fontFamily: 'var(--font-mono)',
                      fontSize: '0.74rem',
                      color: 'var(--ink-muted)',
                    }}
                  >
                    {result.verified.length} verified · {result.discarded.length}{' '}
                    filtered out · {(result.durationMs / 1000).toFixed(1)}s
                  </span>
                </div>
                <p
                  style={{
                    margin: '0 0 6px',
                    color: 'var(--ink-primary)',
                    lineHeight: 1.45,
                  }}
                >
                  <strong>Blindspot check:</strong> {result.blindspotSummary}
                </p>
                <div
                  style={{
                    fontSize: '0.75rem',
                    color: 'var(--ink-muted)',
                  }}
                >
                  Context sent: {result.contextSummary.topicNames.join(', ')} ·{' '}
                  {result.contextSummary.existingSourceCount} active sources
                  checked · {result.contextSummary.mutedSourceCount} muted
                  excluded
                  {result.contextSummary.usedTasteHistory
                    ? ` · ${result.contextSummary.positiveSampleCount} upvotes/saves & ${result.contextSummary.negativeSampleCount} downvotes`
                    : ' · taste history omitted'}
                </div>
              </div>

              {result.verified.length === 0 ? (
                <div
                  className="panel-card"
                  style={{
                    padding: '18px',
                    textAlign: 'center',
                    color: 'var(--ink-secondary)',
                    fontSize: '0.86rem',
                  }}
                >
                  None of the suggested URLs resolved to an active, non-duplicate,
                  calm feed. Try adding a steering note or inspecting the filtered
                  list below.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {result.verified.map((c) => {
                    const roleInfo = ROLE_META[c.epistemicRole]
                    const checked = Boolean(selectedIds[c.id])
                    const chosenScope = scopeOverrides[c.id] ?? c.recommendedScope
                    return (
                      <div
                        key={c.id}
                        className="panel-card"
                        style={{
                          padding: '12px 14px',
                          borderColor: checked
                            ? 'var(--accent-primary)'
                            : 'var(--border-subtle)',
                          opacity: checked ? 1 : 0.72,
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: 10,
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            style={{ marginTop: 4 }}
                            onChange={(e) =>
                              setSelectedIds((prev) => ({
                                ...prev,
                                [c.id]: e.target.checked,
                              }))
                            }
                          />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                flexWrap: 'wrap',
                                gap: 8,
                                marginBottom: 4,
                              }}
                            >
                              <div
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: 6,
                                  flexWrap: 'wrap',
                                }}
                              >
                                <CheckCircle2
                                  size={14}
                                  style={{ color: 'var(--signal-success)' }}
                                />
                                <strong>{c.name}</strong>
                                <span
                                  className="kbd-hint"
                                  style={{
                                    borderColor: roleInfo.color,
                                    color: roleInfo.color,
                                  }}
                                >
                                  {roleInfo.label}
                                </span>
                                <span className="kbd-hint">
                                  {c.connectorType}
                                </span>
                              </div>

                              <select
                                className="lens-select-inline"
                                aria-label={`Scope for ${c.name}`}
                                value={chosenScope}
                                onChange={(e) =>
                                  setScopeOverrides((prev) => ({
                                    ...prev,
                                    [c.id]: e.target.value as 'topic' | 'global',
                                  }))
                                }
                              >
                                {c.recommendedTopicName && (
                                  <option value="topic">
                                    Topic: {c.recommendedTopicName}
                                  </option>
                                )}
                                <option value="global">
                                  Cross-Topic (Global)
                                </option>
                              </select>
                            </div>

                            <p
                              style={{
                                margin: '0 0 6px',
                                fontSize: '0.83rem',
                                color: 'var(--ink-primary)',
                                lineHeight: 1.45,
                              }}
                            >
                              {c.rationale}
                            </p>

                            <div
                              style={{
                                fontSize: '0.77rem',
                                color: 'var(--ink-secondary)',
                                marginBottom: 6,
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 2,
                              }}
                            >
                              <span>
                                <strong>Fills blindspot:</strong>{' '}
                                {c.blindspotCovered}
                              </span>
                              <span>
                                <strong>Known bias:</strong> {c.knownBias}
                              </span>
                            </div>

                            <div
                              style={{
                                fontFamily: 'var(--font-mono)',
                                fontSize: '0.72rem',
                                color: 'var(--ink-muted)',
                                display: 'flex',
                                flexWrap: 'wrap',
                                gap: 10,
                                marginBottom: c.sampleTitles.length > 0 ? 6 : 0,
                              }}
                            >
                              {c.verifiedPostsPerMonth !== null &&
                                c.verifiedPostsPerMonth !== undefined && (
                                  <span>~{c.verifiedPostsPerMonth} posts/mo</span>
                                )}
                              {c.daysSinceLatestPost !== null &&
                                c.daysSinceLatestPost !== undefined && (
                                  <span>
                                    latest{' '}
                                    {c.daysSinceLatestPost === 0
                                      ? 'today'
                                      : `${c.daysSinceLatestPost}d ago`}
                                  </span>
                                )}
                              {c.verifiedAvgWords !== null &&
                                c.verifiedAvgWords !== undefined && (
                                  <span>~{c.verifiedAvgWords} words/post</span>
                                )}
                              {c.semanticAlignment !== null &&
                                c.semanticAlignment !== undefined && (
                                  <span>
                                    fit {Math.round(c.semanticAlignment * 100)}%
                                  </span>
                                )}
                              <a
                                href={c.siteUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                style={{ color: 'var(--ink-secondary)' }}
                              >
                                {c.siteUrl
                                  .replace(/^https?:\/\//, '')
                                  .slice(0, PREVIEW_URL_MAX_CHARS)}{' '}
                                ↗
                              </a>
                            </div>

                            {c.sampleTitles.length > 0 && (
                              <div
                                style={{
                                  fontSize: '0.76rem',
                                  color: 'var(--ink-muted)',
                                  borderLeft: '2px solid var(--border-subtle)',
                                  paddingLeft: 8,
                                }}
                              >
                                {c.sampleTitles
                                  .slice(0, PREVIEW_TITLES_MAX)
                                  .map((t, idx) => (
                                    <div key={idx}>• {t}</div>
                                  ))}
                              </div>
                            )}

                            {c.antiInterestWarning && (
                              <div
                                style={{
                                  marginTop: 6,
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: 5,
                                  fontSize: '0.75rem',
                                  color: '#d97706',
                                }}
                              >
                                <AlertTriangle size={13} />
                                <span>{c.antiInterestWarning}</span>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}

              {result.discarded.length > 0 && (
                <div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setShowDiscarded((prev) => !prev)}
                  >
                    {showDiscarded ? (
                      <ChevronDown size={14} />
                    ) : (
                      <ChevronRight size={14} />
                    )}
                    <span>
                      Filtered Out / Unreachable ({result.discarded.length})
                    </span>
                  </button>
                  {showDiscarded && (
                    <div
                      className="panel-card"
                      style={{
                        marginTop: 6,
                        padding: '10px 12px',
                        fontSize: '0.77rem',
                        color: 'var(--ink-muted)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      {result.discarded.map((d) => (
                        <div key={d.id}>
                          <strong>{d.name}</strong> ({d.siteUrl}) —{' '}
                          <span>{d.rejectionReason || d.status}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {result && result.verified.length > 0 && (
          <div
            style={{
              marginTop: 12,
              paddingTop: 12,
              borderTop: '1px solid var(--border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            {result.broadFirehoses.length > 0 && (
              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: '0.8rem',
                  color: 'var(--ink-secondary)',
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={muteFirehoses}
                  onChange={(e) => setMuteFirehoses(e.target.checked)}
                />
                <span>
                  Mute {result.broadFirehoses.length} broad default firehose
                  {result.broadFirehoses.length === 1 ? '' : 's'} (
                  {result.broadFirehoses
                    .slice(0, PREVIEW_FIREHOSES_MAX)
                    .map((f) => f.name)
                    .join(', ')}
                  {result.broadFirehoses.length > PREVIEW_FIREHOSES_MAX
                    ? '…'
                    : ''}
                  ) for cleaner primary-source signal
                </span>
              </label>
            )}

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 10,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: '0.8rem', color: 'var(--ink-muted)' }}>
                  Add as:
                </span>
                <select
                  className="lens-select-inline"
                  value={subscribeStatus}
                  onChange={(e) =>
                    setSubscribeStatus(
                      e.target.value as 'active' | 'trial' | 'pinned'
                    )
                  }
                >
                  <option value="active">Active (Recommended)</option>
                  <option value="trial">Trial (Auto-decay guarded)</option>
                  <option value="pinned">Pinned (Always kept)</option>
                </select>
              </div>

              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={applying}
                  onClick={onClose}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={selectedCandidates.length === 0 || applying}
                  onClick={() => void handleApply()}
                >
                  {applying
                    ? 'Subscribing & Syncing…'
                    : `Add Selected (${selectedCandidates.length}) & Sync Now`}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
