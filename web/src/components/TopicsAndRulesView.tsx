import { Check, Globe, Palette, Plus, ShieldAlert, SlidersHorizontal, Sparkles, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  CONTENT_MIX_PRIMARY_SHARE,
  TOAST_DURATION_MS,
  TOPIC_NAME_MIN_LENGTH,
  TOPIC_WEIGHT,
} from '@shared/constants.ts'
import {
  ALL_CONTENT_KINDS,
  CONTENT_KIND_META,
  normalizeContentMix,
  READER_LENS_META,
} from '@shared/metrics.ts'
import type {
  ContentKind,
  ReaderLens,
  Topic,
  TopicContentMix,
  UserProfile,
} from '@shared/types.ts'
import {
  CURATED_TOPIC_SWATCHES,
  getTopicHex,
} from '../topicColors.ts'
import { HelpTip } from './HelpTip.tsx'

const LENS_OPTIONS: ReaderLens[] = ['auto', 'researcher', 'engineer', 'balanced']
const MAX_DISPLAY_KEYWORDS = 8

interface TopicsAndRulesViewProps {
  topics: Topic[]
  profile: UserProfile
  onSaveTopic: (input: {
    id?: string
    name: string
    description: string
    keywords?: string[]
    weight?: number
    color?: string | null
    lens?: ReaderLens
    contentMix?: TopicContentMix | null
    enabled?: boolean
  }) => Promise<void>
  onUpdateTopicColor: (id: string, color: string | null) => Promise<void>
  onDeleteTopic: (id: string) => Promise<void>
  onSaveAntiInterests: (
    antiInterestsText: string,
    mutedTerms: string[]
  ) => Promise<void>
  onScoutTopic?: (topicId: string) => void
  onOpenTopicCoach?: () => void
}

function TopicColorPicker({
  value,
  onChange,
  label,
}: {
  value: string
  onChange: (hex: string) => void
  label?: string
}) {
  const normalized = value.toLowerCase()
  const isCurated = CURATED_TOPIC_SWATCHES.some(
    (s) => s.hex.toLowerCase() === normalized
  )

  return (
    <div className="topic-color-picker">
      {label && <span className="topic-color-label">{label}</span>}
      <div className="topic-swatch-row">
        {CURATED_TOPIC_SWATCHES.map((swatch) => {
          const selected = swatch.hex.toLowerCase() === normalized
          return (
            <button
              key={swatch.hex}
              type="button"
              className={`color-swatch-btn ${selected ? 'selected' : ''}`}
              style={{ backgroundColor: swatch.hex }}
              title={`${swatch.name} (${swatch.hex})`}
              aria-label={`Choose ${swatch.name}`}
              onClick={() => onChange(swatch.hex)}
            >
              {selected && <Check size={11} strokeWidth={3} />}
            </button>
          )
        })}

        <label
          className={`color-custom-btn ${!isCurated ? 'selected' : ''}`}
          title="Pick any custom color"
          style={
            !isCurated
              ? { borderColor: normalized, backgroundColor: `${normalized}24` }
              : undefined
          }
        >
          <Palette
            size={13}
            style={!isCurated ? { color: normalized } : undefined}
          />
          <span>Custom</span>
          <input
            type="color"
            className="color-native-input"
            value={normalized}
            onChange={(e) => onChange(e.target.value)}
            aria-label="Pick custom topic color"
          />
        </label>
      </div>
    </div>
  )
}

export function TopicsAndRulesView({
  topics,
  profile,
  onSaveTopic,
  onUpdateTopicColor,
  onDeleteTopic,
  onSaveAntiInterests,
  onScoutTopic,
  onOpenTopicCoach,
}: TopicsAndRulesViewProps) {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [weight, setWeight] = useState<number>(TOPIC_WEIGHT.default)
  const [newLens, setNewLens] = useState<ReaderLens>('auto')
  const [newColor, setNewColor] = useState(CURATED_TOPIC_SWATCHES[0].hex)
  const [savingTopic, setSavingTopic] = useState(false)
  const [editingColorTopicId, setEditingColorTopicId] = useState<string | null>(
    null
  )

  const [antiDraft, setAntiDraft] = useState<string | null>(null)
  const [mutedDraft, setMutedDraft] = useState<string | null>(null)
  const antiText = antiDraft ?? profile.antiInterestsText
  const mutedCsv = mutedDraft ?? profile.mutedTerms.join(', ')
  const [savingRules, setSavingRules] = useState(false)
  const [busyTopicIds, setBusyTopicIds] = useState<Record<string, boolean>>({})
  const [primaryShareDraftByTopic, setPrimaryShareDraftByTopic] = useState<
    Record<string, number>
  >({})
  const [savedBanner, setSavedBanner] = useState<string | null>(null)
  const [errorBanner, setErrorBanner] = useState<string | null>(null)
  const bannerTimerRef = useRef<number | null>(null)

  const flashSavedBanner = useCallback((msg: string) => {
    if (bannerTimerRef.current !== null) {
      window.clearTimeout(bannerTimerRef.current)
    }
    setSavedBanner(msg)
    bannerTimerRef.current = window.setTimeout(() => {
      setSavedBanner(null)
      bannerTimerRef.current = null
    }, TOAST_DURATION_MS)
  }, [])

  useEffect(() => {
    return () => {
      if (bannerTimerRef.current !== null) {
        window.clearTimeout(bannerTimerRef.current)
      }
    }
  }, [])

  const handleToggleTopic = async (t: Topic) => {
    if (busyTopicIds[t.id]) return
    setBusyTopicIds((prev) => ({ ...prev, [t.id]: true }))
    setErrorBanner(null)
    try {
      await onSaveTopic({
        id: t.id,
        name: t.name,
        description: t.description,
        weight: t.weight,
        color: t.color,
        lens: t.lens,
        enabled: !t.enabled,
      })
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Could not update topic'
      )
    } finally {
      setBusyTopicIds((prev) => {
        const next = { ...prev }
        delete next[t.id]
        return next
      })
    }
  }

  const [editingMixTopicId, setEditingMixTopicId] = useState<string | null>(null)

  const handleChangeLens = async (t: Topic, nextLens: ReaderLens) => {
    if (busyTopicIds[t.id] || t.lens === nextLens) return
    setBusyTopicIds((prev) => ({ ...prev, [t.id]: true }))
    setErrorBanner(null)
    try {
      await onSaveTopic({
        id: t.id,
        name: t.name,
        description: t.description,
        weight: t.weight,
        color: t.color,
        lens: nextLens,
        enabled: t.enabled,
      })
      flashSavedBanner(
        `Switched “${t.name}” to ${READER_LENS_META[nextLens].label} lens — sources & ranking updated.`
      )
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Could not update topic lens'
      )
    } finally {
      setBusyTopicIds((prev) => {
        const next = { ...prev }
        delete next[t.id]
        return next
      })
    }
  }

  const handleUpdateContentMix = async (t: Topic, nextMix: TopicContentMix) => {
    if (busyTopicIds[t.id]) return
    setBusyTopicIds((prev) => ({ ...prev, [t.id]: true }))
    setErrorBanner(null)
    try {
      await onSaveTopic({
        id: t.id,
        name: t.name,
        description: t.description,
        weight: t.weight,
        color: t.color,
        lens: t.lens,
        contentMix: nextMix,
        enabled: t.enabled,
      })
      flashSavedBanner(
        `Updated Content Mix for “${t.name}” — feed slots & filters applied immediately.`
      )
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Could not update content mix'
      )
    } finally {
      setPrimaryShareDraftByTopic((prev) => {
        if (!(t.id in prev)) return prev
        const next = { ...prev }
        delete next[t.id]
        return next
      })
      setBusyTopicIds((prev) => {
        const next = { ...prev }
        delete next[t.id]
        return next
      })
    }
  }

  const commitPrimaryShareDraft = (t: Topic, resolvedMix: TopicContentMix) => {
    const draftPct = primaryShareDraftByTopic[t.id]
    if (draftPct === undefined) return
    const currentPct = Math.round(resolvedMix.primaryShare * 100)
    if (draftPct === currentPct) {
      setPrimaryShareDraftByTopic((prev) => {
        const next = { ...prev }
        delete next[t.id]
        return next
      })
      return
    }
    void handleUpdateContentMix(t, {
      ...resolvedMix,
      primaryShare: draftPct / 100,
    })
  }

  const handleDeleteTopic = async (t: Topic) => {
    if (busyTopicIds[t.id]) return
    setBusyTopicIds((prev) => ({ ...prev, [t.id]: true }))
    setErrorBanner(null)
    try {
      await onDeleteTopic(t.id)
      if (editingColorTopicId === t.id) setEditingColorTopicId(null)
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Could not delete topic'
      )
    } finally {
      setBusyTopicIds((prev) => {
        const next = { ...prev }
        delete next[t.id]
        return next
      })
    }
  }

  const handleAddTopic = async (e: React.FormEvent) => {
    e.preventDefault()
    if (savingTopic) return
    const trimmedName = name.trim()
    if (trimmedName.length < TOPIC_NAME_MIN_LENGTH) {
      setErrorBanner(
        `Topic name must be at least ${TOPIC_NAME_MIN_LENGTH} characters.`
      )
      return
    }
    const existingMatch = topics.find(
      (t) => t.name.trim().toLowerCase() === trimmedName.toLowerCase()
    )
    setSavingTopic(true)
    setErrorBanner(null)
    try {
      await onSaveTopic({
        name: trimmedName,
        description: description.trim() || trimmedName,
        weight,
        color: newColor,
        lens: newLens,
        enabled: true,
      })
      setName('')
      setDescription('')
      setWeight(TOPIC_WEIGHT.default)
      setNewLens('auto')
      setNewColor(
        CURATED_TOPIC_SWATCHES[(topics.length + 1) % CURATED_TOPIC_SWATCHES.length]
          .hex
      )
      flashSavedBanner(
        existingMatch
          ? `Updated existing topic “${existingMatch.name}” — feeds & ranking refreshed.`
          : 'Topic added — matching clean feeds & search streams updated.'
      )
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Could not add topic'
      )
    } finally {
      setSavingTopic(false)
    }
  }

  const handleSaveNoiseRules = async (e: React.FormEvent) => {
    e.preventDefault()
    if (savingRules) return
    setSavingRules(true)
    setErrorBanner(null)
    try {
      const terms = mutedCsv
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      await onSaveAntiInterests(antiText, terms)
      setAntiDraft(null)
      setMutedDraft(null)
      flashSavedBanner('Anti-interest & mute rules updated and scores recomputed.')
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Could not save mute rules'
      )
    } finally {
      setSavingRules(false)
    }
  }

  return (
    <div>
      {savedBanner && (
        <div
          className="panel-card"
          style={{
            background: 'var(--signal-positive-soft)',
            borderColor: 'var(--signal-positive)',
            color: 'var(--signal-positive)',
            padding: '10px 16px',
            fontWeight: 500,
          }}
        >
          {savedBanner}
        </div>
      )}

      {errorBanner && (
        <div
          className="panel-card"
          style={{
            borderColor: 'var(--signal-danger)',
            color: 'var(--signal-danger)',
            padding: '10px 16px',
            fontWeight: 500,
          }}
        >
          {errorBanner}
        </div>
      )}

      <section className="panel-card">
        <div className="section-header-row">
          <h2 className="section-heading">Add a New Interest Topic</h2>
          {onOpenTopicCoach && (
            <button
              id="open-topic-coach-btn"
              type="button"
              className="btn btn-sm"
              onClick={onOpenTopicCoach}
              title="Collaborate with an AI Topic Architect to craft strong topic descriptions, anchor keywords, and anti-noise rules"
            >
              <Sparkles size={13} />
              <span>Build with AI</span>
            </button>
          )}
        </div>
        <form onSubmit={handleAddTopic} className="form-grid">
          <div>
            <label htmlFor="new-topic-name" className="field-label">
              Topic Name
            </label>
            <input
              id="new-topic-name"
              className="text-input"
              placeholder="e.g., Distributed Systems, Security, AI, Macro"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </div>

          <div className="topic-form-split">
            <div>
              <label htmlFor="new-topic-weight" className="field-label">
                Priority Weight ({weight.toFixed(1)}×)
              </label>
              <div className="topic-slider-wrap">
                <input
                  id="new-topic-weight"
                  type="range"
                  min={TOPIC_WEIGHT.min}
                  max={TOPIC_WEIGHT.max}
                  step={TOPIC_WEIGHT.step}
                  value={weight}
                  onChange={(e) => setWeight(Number(e.target.value))}
                />
              </div>
            </div>
            <div>
              <label
                htmlFor="new-topic-lens"
                className="field-label label-with-help"
              >
                <span>Signal Lens</span>
                <HelpTip label="About Signal Lenses">
                  Balanced blends independent articles, community velocity,
                  builder adoption, and primary sources evenly. Deep / Primary
                  prioritizes primary sources, deep analysis, and formal venues
                  while discounting star-chasing. Builder / Practical
                  prioritizes open-source releases, GitHub traction, and active
                  engineering threads.
                </HelpTip>
              </label>
              <select
                id="new-topic-lens"
                className="select-input"
                value={newLens}
                onChange={(e) => setNewLens(e.target.value as ReaderLens)}
              >
                {LENS_OPTIONS.map((opt) => (
                  <option key={opt} value={opt}>
                    {READER_LENS_META[opt].label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <p className="topic-lens-note">
            <strong>{READER_LENS_META[newLens].label}:</strong>{' '}
            {READER_LENS_META[newLens].summary}
          </p>

          <div>
            <label htmlFor="new-topic-desc" className="field-label">
              What specifically do you want to see?
            </label>
            <textarea
              id="new-topic-desc"
              className="text-area"
              placeholder="CRDTs, SQLite in the browser, sync protocols, offline-first architecture, ElectricSQL, Automerge…"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>

          <div>
            <span className="field-label">Topic Color</span>
            <TopicColorPicker value={newColor} onChange={setNewColor} />
          </div>

          <div className="form-actions-end">
            <button
              id="add-topic-submit-btn"
              type="submit"
              className="btn btn-primary"
              disabled={savingTopic}
            >
              <Plus size={15} />
              <span>{savingTopic ? 'Adding & Discovering…' : 'Add Topic'}</span>
            </button>
          </div>
        </form>
      </section>

      <section style={{ marginBottom: 24 }}>
        <div className="section-header-row" style={{ marginBottom: 12 }}>
          <h2 className="section-heading">Your Topics ({topics.length})</h2>
        </div>

        {topics.length === 0 && (
          <div className="panel-card" style={{ textAlign: 'center', padding: '24px 18px' }}>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>No interest topics yet</div>
            <p className="section-subcopy" style={{ margin: 0 }}>
              Add your first topic above or use &ldquo;Build with AI&rdquo; to craft a focused profile.
            </p>
          </div>
        )}

        {topics.map((t) => {
          const activeHex = getTopicHex(t.name, t.color)
          const pickerOpen = editingColorTopicId === t.id
          const mixOpen = editingMixTopicId === t.id
          const currentLens: ReaderLens = t.lens ?? 'auto'
          const resolvedMix = normalizeContentMix(t.contentMix)
          const primaryPct =
            primaryShareDraftByTopic[t.id] ??
            Math.round(resolvedMix.primaryShare * 100)
          const secondaryPct = 100 - primaryPct
          const isBusy = Boolean(busyTopicIds[t.id])
          return (
            <article
              key={t.id}
              className={`panel-card topic-card ${t.enabled ? '' : 'is-paused'}`}
            >
              <div className="topic-card-header">
                <div className="topic-card-title-group">
                  <button
                    type="button"
                    className="topic-dot-trigger"
                    style={{ backgroundColor: activeHex }}
                    title="Change topic color"
                    aria-label={`Change color for ${t.name}`}
                    onClick={() =>
                      setEditingColorTopicId(pickerOpen ? null : t.id)
                    }
                  />
                  <div className="topic-card-title-body">
                    <h3 className="topic-card-title">{t.name}</h3>
                    <span className="kbd-hint">{t.weight.toFixed(2)}×</span>
                  </div>
                </div>

                <div className="topic-card-lifecycle">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={isBusy}
                    onClick={() => void handleToggleTopic(t)}
                  >
                    {isBusy ? 'Updating…' : t.enabled ? 'Pause' : 'Enable'}
                  </button>
                  <button
                    type="button"
                    className="icon-btn danger"
                    disabled={isBusy}
                    onClick={() => void handleDeleteTopic(t)}
                    title="Delete topic"
                    aria-label={`Delete ${t.name}`}
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              </div>

              {t.description && (
                <p className="topic-card-desc">{t.description}</p>
              )}

              {t.keywords.length > 0 && (
                <div className="topic-keywords">
                  {t.keywords.slice(0, MAX_DISPLAY_KEYWORDS).map((kw) => (
                    <span key={kw} className="topic-keyword-chip">
                      {kw}
                    </span>
                  ))}
                </div>
              )}

              <div className="topic-card-toolbar">
                <select
                  className="lens-select-inline"
                  aria-label={`Signal lens for ${t.name}`}
                  value={currentLens}
                  disabled={isBusy}
                  title={`${READER_LENS_META[currentLens].label} lens — Prioritizes: ${READER_LENS_META[currentLens].prioritizes} Discounts: ${READER_LENS_META[currentLens].discounts}`}
                  onChange={(e) =>
                    void handleChangeLens(t, e.target.value as ReaderLens)
                  }
                >
                  {LENS_OPTIONS.map((opt) => (
                    <option key={opt} value={opt}>
                      Lens: {READER_LENS_META[opt].label}
                    </option>
                  ))}
                </select>

                <div className="topic-toolbar-actions">
                  {onScoutTopic && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={!t.enabled}
                      onClick={() => onScoutTopic(t.id)}
                      title={
                        t.enabled
                          ? 'Use live web search (LLM API) to scout profound primary blogs, labs, critics, and feeds for this topic'
                          : 'Enable this topic first to scout sources for it'
                      }
                    >
                      <Globe size={14} />
                      <span>Scout</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className={`btn btn-ghost btn-sm ${mixOpen ? 'active' : ''}`}
                    onClick={() =>
                      setEditingMixTopicId(mixOpen ? null : t.id)
                    }
                    title="Configure primary share & toggle allowed content types (papers, opportunities, essays, releases, debates, policy)"
                  >
                    <SlidersHorizontal size={14} />
                    <span>
                      Mix ({resolvedMix.enabledKinds.length}/{ALL_CONTENT_KINDS.length})
                    </span>
                  </button>
                  <button
                    type="button"
                    className={`btn btn-ghost btn-sm ${
                      pickerOpen ? 'active' : ''
                    }`}
                    onClick={() =>
                      setEditingColorTopicId(pickerOpen ? null : t.id)
                    }
                    title="Choose topic color"
                  >
                    <Palette size={14} style={{ color: activeHex }} />
                    <span>Color</span>
                  </button>
                </div>
              </div>

              {mixOpen && (
                <div className="topic-mix-panel">
                  <div className="topic-mix-header">
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        flexWrap: 'wrap',
                      }}
                    >
                      <span className="label-with-help">
                        <strong>Content Mix &amp; Filter</strong>
                        <HelpTip label="About Content Mix Slots">
                          Keep your primary priority (e.g. Research Papers) at
                          your chosen share while reserving the remaining slots
                          round-robin across enabled secondary types (CFPs,
                          fellowships, essays, releases, debates, lab policy).
                          Uncheck any type to filter it out completely.
                        </HelpTip>
                      </span>
                      <select
                        className="lens-select-inline"
                        aria-label={`Primary content type for ${t.name}`}
                        value={resolvedMix.primaryKind ?? 'none'}
                        disabled={isBusy}
                        onChange={(e) => {
                          const val = e.target.value
                          const nextPrimary =
                            val === 'none' ? null : (val as ContentKind)
                          const nextEnabled =
                            nextPrimary &&
                            !resolvedMix.enabledKinds.includes(nextPrimary)
                              ? [...resolvedMix.enabledKinds, nextPrimary]
                              : resolvedMix.enabledKinds
                          void handleUpdateContentMix(t, {
                            ...resolvedMix,
                            primaryKind: nextPrimary,
                            enabledKinds: nextEnabled,
                          })
                        }}
                      >
                        <option value="none">Primary: Unconstrained</option>
                        {ALL_CONTENT_KINDS.map((k) => (
                          <option key={k} value={k}>
                            Primary: {CONTENT_KIND_META[k].label}
                          </option>
                        ))}
                      </select>
                    </div>

                    {resolvedMix.primaryKind && (
                      <label
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 8,
                          fontSize: '0.78rem',
                        }}
                      >
                        <span>
                          {CONTENT_KIND_META[resolvedMix.primaryKind].shortLabel}{' '}
                          <strong>{primaryPct}%</strong> · Diverse Mix{' '}
                          <strong>{secondaryPct}%</strong>
                        </span>
                        <input
                          type="range"
                          min={CONTENT_MIX_PRIMARY_SHARE.min * 100}
                          max={CONTENT_MIX_PRIMARY_SHARE.max * 100}
                          step={CONTENT_MIX_PRIMARY_SHARE.stepPercent}
                          value={primaryPct}
                          aria-label={`Primary share percentage for ${t.name}`}
                          onChange={(e) => {
                            const val = Number(e.target.value)
                            setPrimaryShareDraftByTopic((prev) => ({
                              ...prev,
                              [t.id]: val,
                            }))
                          }}
                          onPointerUp={() =>
                            commitPrimaryShareDraft(t, resolvedMix)
                          }
                          onKeyUp={() =>
                            commitPrimaryShareDraft(t, resolvedMix)
                          }
                          onBlur={() =>
                            commitPrimaryShareDraft(t, resolvedMix)
                          }
                          style={{ width: 110 }}
                        />
                      </label>
                    )}
                  </div>

                  <div className="topic-mix-pills">
                    {ALL_CONTENT_KINDS.map((kind) => {
                      const isEnabled = resolvedMix.enabledKinds.includes(kind)
                      const isPrimary = resolvedMix.primaryKind === kind
                      const meta = CONTENT_KIND_META[kind]
                      return (
                        <button
                          key={kind}
                          type="button"
                          className={`mix-kind-chip ${
                            isEnabled ? 'enabled' : ''
                          } ${isPrimary ? 'primary' : ''}`}
                          disabled={
                            isBusy ||
                            (isEnabled && resolvedMix.enabledKinds.length === 1)
                          }
                          title={`${meta.label}: ${meta.description}${
                            isEnabled
                              ? ' (click to filter out)'
                              : ' (click to include)'
                          }`}
                          onClick={() => {
                            const nextEnabled = isEnabled
                              ? resolvedMix.enabledKinds.filter((k) => k !== kind)
                              : [...resolvedMix.enabledKinds, kind]
                            if (nextEnabled.length === 0) return
                            const nextPrimary =
                              resolvedMix.primaryKind === kind && !nextEnabled.includes(kind)
                                ? nextEnabled[0] ?? null
                                : resolvedMix.primaryKind
                            void handleUpdateContentMix(t, {
                              ...resolvedMix,
                              primaryKind: nextPrimary,
                              enabledKinds: nextEnabled,
                            })
                          }}
                        >
                          {isEnabled && <Check size={12} strokeWidth={2.5} />}
                          <span>{meta.label}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}

              {pickerOpen && (
                <div className="topic-inline-color-panel">
                  <TopicColorPicker
                    value={activeHex}
                    onChange={(hex) => void onUpdateTopicColor(t.id, hex)}
                  />
                </div>
              )}
            </article>
          )
        })}
      </section>

      <section className="panel-card">
        <div className="section-header-row" style={{ marginBottom: 8 }}>
          <h2 className="section-heading">
            <ShieldAlert size={17} />
            <span>Anti-Interests &amp; Mute Rules</span>
          </h2>
        </div>
        <p className="section-subcopy">
          Stories matching these themes or phrases receive heavy ranking penalties
          locally and are filtered out of your stream.
        </p>

        <form onSubmit={handleSaveNoiseRules} className="form-grid">
          <div>
            <label htmlFor="anti-interests-textarea" className="field-label">
              Plain-English Anti-Interests
            </label>
            <textarea
              id="anti-interests-textarea"
              className="text-area"
              value={antiText}
              onChange={(e) => setAntiDraft(e.target.value)}
            />
          </div>

          <div>
            <label htmlFor="muted-terms-input" className="field-label">
              Exact Muted Keywords / Phrases (comma-separated)
            </label>
            <input
              id="muted-terms-input"
              className="text-input"
              value={mutedCsv}
              onChange={(e) => setMutedDraft(e.target.value)}
              placeholder="memecoin, airdrop, sponsored, price prediction"
            />
          </div>

          <div className="form-actions-end">
            <button
              id="save-noise-rules-btn"
              type="submit"
              className="btn btn-primary"
              disabled={savingRules}
            >
              {savingRules ? 'Saving…' : 'Save Mute Rules'}
            </button>
          </div>
        </form>
      </section>
    </div>
  )
}
