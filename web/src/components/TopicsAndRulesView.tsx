import { Check, Palette, Plus, ShieldAlert, Trash2 } from 'lucide-react'
import { useState } from 'react'
import type { Topic, UserProfile } from '@shared/types.ts'
import {
  CURATED_TOPIC_SWATCHES,
  getTopicHex,
} from '../topicColors.ts'

interface TopicsAndRulesViewProps {
  topics: Topic[]
  profile: UserProfile
  onSaveTopic: (input: {
    id?: string
    name: string
    description: string
    weight?: number
    color?: string | null
    enabled?: boolean
  }) => Promise<void>
  onUpdateTopicColor: (id: string, color: string | null) => Promise<void>
  onDeleteTopic: (id: string) => Promise<void>
  onSaveAntiInterests: (
    antiInterestsText: string,
    mutedTerms: string[]
  ) => Promise<void>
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
}: TopicsAndRulesViewProps) {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [weight, setWeight] = useState(1.1)
  const [newColor, setNewColor] = useState(CURATED_TOPIC_SWATCHES[0].hex)
  const [savingTopic, setSavingTopic] = useState(false)
  const [editingColorTopicId, setEditingColorTopicId] = useState<string | null>(
    null
  )

  const [antiText, setAntiText] = useState(profile.antiInterestsText)
  const [mutedCsv, setMutedCsv] = useState(profile.mutedTerms.join(', '))
  const [savingRules, setSavingRules] = useState(false)
  const [busyTopicIds, setBusyTopicIds] = useState<Record<string, boolean>>({})
  const [savedBanner, setSavedBanner] = useState<string | null>(null)
  const [errorBanner, setErrorBanner] = useState<string | null>(null)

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
    const trimmedName = name.trim()
    if (!trimmedName) return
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
        enabled: true,
      })
      setName('')
      setDescription('')
      setWeight(1.1)
      setNewColor(
        CURATED_TOPIC_SWATCHES[(topics.length + 1) % CURATED_TOPIC_SWATCHES.length]
          .hex
      )
      setSavedBanner(
        existingMatch
          ? `Updated existing topic “${existingMatch.name}” — feeds & ranking refreshed.`
          : 'Topic added — matching clean feeds & search streams updated.'
      )
      setTimeout(() => setSavedBanner(null), 4000)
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
    setSavingRules(true)
    setErrorBanner(null)
    try {
      const terms = mutedCsv
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      await onSaveAntiInterests(antiText, terms)
      setSavedBanner('Anti-interest & mute rules updated and scores recomputed.')
      setTimeout(() => setSavedBanner(null), 3500)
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
      <header className="edition-header">
        <div className="edition-eyebrow">Curation Profile</div>
        <h1 className="edition-title">Topics &amp; Anti-Noise Rules</h1>
        <p className="edition-overview">
          Describe what you want to read in plain English. Wirecut matches your
          topics via semantic embeddings + FTS5 BM25, and automatically trials
          clean sources for every active topic.
        </p>
      </header>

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
        <h2 style={{ margin: '0 0 12px', fontSize: '1.05rem' }}>
          Add a New Interest Topic
        </h2>
        <form onSubmit={handleAddTopic} className="form-grid">
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'minmax(0, 1fr) 160px',
              gap: 12,
            }}
          >
            <div>
              <label htmlFor="new-topic-name" className="field-label">
                Topic Name
              </label>
              <input
                id="new-topic-name"
                className="text-input"
                placeholder="e.g., Local-First Software & Sync Engines"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </div>
            <div>
              <label htmlFor="new-topic-weight" className="field-label">
                Priority Weight ({weight.toFixed(1)}×)
              </label>
              <input
                id="new-topic-weight"
                type="range"
                min="0.5"
                max="2.0"
                step="0.1"
                value={weight}
                onChange={(e) => setWeight(Number(e.target.value))}
                style={{ width: '100%', marginTop: 10 }}
              />
            </div>
          </div>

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

          <div>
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

      <section style={{ marginBottom: 28 }}>
        <h2 style={{ fontSize: '1.05rem', margin: '0 0 12px' }}>
          Your Topics ({topics.length})
        </h2>

        {topics.map((t) => {
          const activeHex = getTopicHex(t.name, t.color)
          const pickerOpen = editingColorTopicId === t.id
          return (
            <div
              key={t.id}
              className="panel-card"
              style={{
                opacity: t.enabled ? 1 : 0.6,
                padding: '16px 20px',
                marginBottom: 12,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  justifyContent: 'space-between',
                  gap: 12,
                }}
              >
                <div style={{ flex: 1 }}>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      marginBottom: 4,
                    }}
                  >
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
                    <strong style={{ fontSize: '1rem' }}>{t.name}</strong>
                    <span className="kbd-hint">{t.weight.toFixed(2)}× weight</span>
                  </div>
                  <p
                    style={{
                      margin: '0 0 8px',
                      fontSize: '0.88rem',
                      color: 'var(--ink-secondary)',
                    }}
                  >
                    {t.description}
                  </p>
                  <div className="source-badges">
                    {t.keywords.slice(0, 8).map((kw) => (
                      <span key={kw} className="source-badge">
                        {kw}
                      </span>
                    ))}
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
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
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={Boolean(busyTopicIds[t.id])}
                    onClick={() => void handleToggleTopic(t)}
                  >
                    {t.enabled ? 'Pause' : 'Enable'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={Boolean(busyTopicIds[t.id])}
                    onClick={() => void handleDeleteTopic(t)}
                    title="Delete topic"
                    aria-label={`Delete ${t.name}`}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>

              {pickerOpen && (
                <div className="topic-inline-color-panel">
                  <TopicColorPicker
                    value={activeHex}
                    onChange={(hex) => void onUpdateTopicColor(t.id, hex)}
                  />
                </div>
              )}
            </div>
          )
        })}
      </section>

      <section className="panel-card">
        <h2
          style={{
            margin: '0 0 8px',
            fontSize: '1.05rem',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
          }}
        >
          <ShieldAlert size={17} />
          <span>Anti-Interests &amp; Mute Rules</span>
        </h2>
        <p
          style={{
            margin: '0 0 14px',
            fontSize: '0.86rem',
            color: 'var(--ink-secondary)',
          }}
        >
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
              onChange={(e) => setAntiText(e.target.value)}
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
              onChange={(e) => setMutedCsv(e.target.value)}
              placeholder="memecoin, airdrop, sponsored, price prediction"
            />
          </div>

          <div>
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
