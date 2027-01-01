import {
  ArrowRight,
  Check,
  MessageSquare,
  RefreshCw,
  Send,
  Settings,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  API_KEY_MIN_LENGTH,
  TOPIC_NAME_MIN_LENGTH,
} from '@shared/constants.ts'
import type {
  ReaderLens,
  Topic,
  TopicCoachDraftTopic,
  TopicCoachMessage,
  UserProfile,
} from '@shared/types.ts'
import { api } from '../api.ts'
import { LlmModelSelector } from './LlmModelSelector.tsx'

const INPUT_FOCUS_DELAY_MS = 20

function isLlmReady(profile: UserProfile): boolean {
  const cfg = profile.llmConfig
  if (!cfg || cfg.provider === 'none') return false
  if (cfg.provider === 'ollama') return true
  return Boolean(cfg.apiKey && cfg.apiKey.trim().length >= API_KEY_MIN_LENGTH)
}

interface EditableDraftTopic {
  name: string
  description: string
  keywordsText: string
  lens: ReaderLens
  weight: number
  rationale?: string
}

function toEditableTopics(topics: TopicCoachDraftTopic[]): EditableDraftTopic[] {
  return topics.map((t) => ({
    name: t.name,
    description: t.description,
    keywordsText: t.keywords.join(', '),
    lens: t.lens,
    weight: t.weight,
    rationale: t.rationale,
  }))
}

interface TopicCoachModalProps {
  profile: UserProfile
  onClose: () => void
  onOpenSettings: () => void
  onApplyProfile: (payload: {
    topics: Array<{
      name: string
      description: string
      keywords: string[]
      lens: ReaderLens
      weight: number
    }>
    mergeAntiInterests: string[]
    scoutAfter: boolean
    scoutSteeringHint?: string
  }) => Promise<Topic[]>
}

export function TopicCoachModal({
  profile,
  onClose,
  onOpenSettings,
  onApplyProfile,
}: TopicCoachModalProps) {
  const [messages, setMessages] = useState<TopicCoachMessage[]>([])
  const [draftInput, setDraftInput] = useState('')
  const [modelOverride, setModelOverride] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [questions, setQuestions] = useState<string[]>([])
  const [draftTopics, setDraftTopics] = useState<EditableDraftTopic[]>([])
  const [suggestedAnti, setSuggestedAnti] = useState<string[]>([])
  const [mergeAnti, setMergeAnti] = useState(true)
  const [steeringHint, setSteeringHint] = useState('')
  const [lastModelUsed, setLastModelUsed] = useState<string | null>(null)

  const chatEndRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)

  const llmConfigured = isLlmReady(profile)
  const activeModel = modelOverride ?? (profile.llmConfig.model ?? '')

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !sending && !saving) {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, saving, sending])

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [messages.length, draftTopics.length])

  const sendMessage = async (textOverride?: string) => {
    const text = (textOverride ?? draftInput).trim()
    if (!text || !llmConfigured || sending) return

    const nextMessages: TopicCoachMessage[] = [
      ...messages,
      { role: 'user', content: text },
    ]
    setMessages(nextMessages)
    if (!textOverride) setDraftInput('')
    setSending(true)
    setError(null)

    try {
      const res = await api.coachTopics({
        messages: nextMessages,
        model: activeModel.trim() || undefined,
      })
      setMessages([
        ...nextMessages,
        { role: 'assistant', content: res.reply },
      ])
      setQuestions(res.questions ?? [])
      setLastModelUsed(`${res.provider} / ${res.model}`)
      if (res.draft && res.draft.topics.length > 0) {
        setDraftTopics(toEditableTopics(res.draft.topics))
        setSuggestedAnti(res.draft.suggestedAntiInterests ?? [])
        setSteeringHint(res.draft.scoutSteeringHint ?? '')
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not reach the Topic Profile Helper.'
      )
    } finally {
      setSending(false)
      setTimeout(() => inputRef.current?.focus(), INPUT_FOCUS_DELAY_MS)
    }
  }

  const updateDraftTopic = (
    idx: number,
    patch: Partial<EditableDraftTopic>
  ) => {
    setDraftTopics((prev) =>
      prev.map((item, i) => (i === idx ? { ...item, ...patch } : item))
    )
  }

  const removeDraftTopic = (idx: number) => {
    setDraftTopics((prev) => prev.filter((_, i) => i !== idx))
  }

  const handleSave = async (scoutAfter: boolean) => {
    const validTopics = draftTopics
      .map((t) => ({
        name: t.name.trim(),
        description: t.description.trim() || t.name.trim(),
        keywords: t.keywordsText
          .split(',')
          .map((k) => k.trim())
          .filter(Boolean),
        lens: t.lens,
        weight: t.weight,
      }))
      .filter((t) => t.name.length >= TOPIC_NAME_MIN_LENGTH)

    if (validTopics.length === 0 || saving) return
    setSaving(true)
    setError(null)
    try {
      await onApplyProfile({
        topics: validTopics,
        mergeAntiInterests: mergeAnti ? suggestedAnti : [],
        scoutAfter,
        scoutSteeringHint: steeringHint.trim() || undefined,
      })
      onClose()
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Could not save topic profile.'
      )
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="AI Topic Profile Helper"
      onClick={(e) => {
        if (e.target === e.currentTarget && !sending && !saving) onClose()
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
            marginBottom: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Sparkles size={18} />
            <h2 style={{ margin: 0, fontSize: '1.08rem' }}>
              AI Topic Profile Helper
            </h2>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={sending || saving}
            onClick={onClose}
            aria-label="Close topic helper"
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
                Connect an LLM API Key (or Local Ollama) to Use the Topic Helper
              </div>
              <p
                style={{
                  margin: '0 0 12px',
                  fontSize: '0.84rem',
                  color: 'var(--ink-secondary)',
                  lineHeight: 1.5,
                }}
              >
                The interactive Topic Helper collaborates with you in 1–2 turns
                to craft dense topic descriptions, anchor keywords, signal
                lenses, and anti-noise rules that make both local ranking and
                Source Scout dramatically sharper.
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
                <span>Open Settings to Configure LLM</span>
              </button>
            </div>
          ) : (
            <>
              <div
                className="panel-card"
                style={{ padding: '10px 14px', marginBottom: 12 }}
              >
                <LlmModelSelector
                  idPrefix="topic-coach-model"
                  provider={profile.llmConfig.provider}
                  value={activeModel}
                  onChange={setModelOverride}
                  disabled={sending || saving}
                  label={`Model (${profile.llmConfig.provider})`}
                  autoFetch={true}
                  headerAction={
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={sending || saving}
                      onClick={() => {
                        onClose()
                        onOpenSettings()
                      }}
                      style={{ padding: '2px 8px', fontSize: '0.73rem' }}
                    >
                      <Settings size={11} />
                      <span>Provider / Key</span>
                    </button>
                  }
                />
              </div>

              {messages.length === 0 ? (
                <div
                  className="panel-card"
                  style={{
                    padding: '14px 16px',
                    marginBottom: 12,
                    fontSize: '0.84rem',
                    color: 'var(--ink-secondary)',
                    lineHeight: 1.55,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      fontWeight: 600,
                      color: 'var(--ink-primary)',
                      marginBottom: 6,
                    }}
                  >
                    <MessageSquare size={14} />
                    <span>Tell me what you want to follow</span>
                  </div>
                  Describe your interests in plain language — your role,
                  specific sub-problems or open questions you care about, and
                  what kind of filler you want to avoid. I&apos;ll ask a couple
                  of quick clarifying questions if needed, then build a
                  ready-to-scout topic profile.
                </div>
              ) : (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    marginBottom: 12,
                  }}
                >
                  {messages.map((m, idx) => (
                    <div
                      key={`${m.role}-${idx}`}
                      className="panel-card"
                      style={{
                        padding: '10px 14px',
                        margin: 0,
                        background:
                          m.role === 'user'
                            ? 'var(--bg-elevated)'
                            : 'var(--bg-surface)',
                        borderColor:
                          m.role === 'user'
                            ? 'var(--border-strong)'
                            : 'var(--border-subtle)',
                      }}
                    >
                      <div
                        style={{
                          fontSize: '0.7rem',
                          fontWeight: 700,
                          textTransform: 'uppercase',
                          letterSpacing: '0.04em',
                          color: 'var(--ink-muted)',
                          marginBottom: 4,
                        }}
                      >
                        {m.role === 'user' ? 'You' : 'Topic Architect'}
                      </div>
                      <div
                        style={{
                          fontSize: '0.85rem',
                          lineHeight: 1.5,
                          whiteSpace: 'pre-wrap',
                        }}
                      >
                        {m.content}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {questions.length > 0 && !sending && (
                <div
                  className="panel-card"
                  style={{
                    padding: '10px 14px',
                    marginBottom: 12,
                    borderColor: 'var(--accent-primary)',
                  }}
                >
                  <div
                    className="field-label"
                    style={{ marginBottom: 6, fontSize: '0.75rem' }}
                  >
                    Quick Clarifying Questions
                  </div>
                  <ol
                    style={{
                      margin: 0,
                      paddingLeft: 18,
                      fontSize: '0.82rem',
                      lineHeight: 1.55,
                      color: 'var(--ink-secondary)',
                    }}
                  >
                    {questions.map((q, i) => (
                      <li key={i} style={{ marginBottom: 4 }}>
                        {q}
                      </li>
                    ))}
                  </ol>
                </div>
              )}

              {draftTopics.length > 0 && (
                <div
                  className="panel-card"
                  style={{
                    padding: '14px 16px',
                    marginBottom: 12,
                    borderColor: 'var(--signal-positive)',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      marginBottom: 10,
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 600, fontSize: '0.92rem' }}>
                        Draft Topic Profile ({draftTopics.length}{' '}
                        {draftTopics.length === 1 ? 'topic' : 'topics'})
                      </div>
                      <div
                        style={{ fontSize: '0.76rem', color: 'var(--ink-muted)' }}
                      >
                        Edit any field directly, or keep chatting below to
                        refine before saving.
                        {lastModelUsed ? ` · ${lastModelUsed}` : ''}
                      </div>
                    </div>
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 12,
                    }}
                  >
                    {draftTopics.map((topic, idx) => (
                      <div
                        key={idx}
                        style={{
                          padding: '12px 14px',
                          borderRadius: 10,
                          border: '1px solid var(--border-subtle)',
                          background: 'var(--bg-elevated)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 8,
                        }}
                      >
                        <div
                          style={{
                            display: 'grid',
                            gridTemplateColumns: 'minmax(0, 1fr) 170px auto',
                            gap: 8,
                            alignItems: 'end',
                          }}
                        >
                          <div>
                            <label className="field-label">Topic Name</label>
                            <input
                              className="text-input"
                              value={topic.name}
                              disabled={saving}
                              onChange={(e) =>
                                updateDraftTopic(idx, { name: e.target.value })
                              }
                            />
                          </div>
                          <div>
                            <label className="field-label">Signal Lens</label>
                            <select
                              className="select-input"
                              value={topic.lens}
                              disabled={saving}
                              onChange={(e) =>
                                updateDraftTopic(idx, {
                                  lens: e.target.value as ReaderLens,
                                })
                              }
                            >
                              <option value="researcher">
                                Deep / Primary
                              </option>
                              <option value="engineer">
                                Builder / Practical
                              </option>
                              <option value="balanced">Balanced</option>
                              <option value="auto">Auto</option>
                            </select>
                          </div>
                          {draftTopics.length > 1 && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              disabled={saving}
                              onClick={() => removeDraftTopic(idx)}
                              title="Remove drafted topic"
                              aria-label={`Remove ${topic.name}`}
                            >
                              <Trash2 size={14} />
                            </button>
                          )}
                        </div>

                        <div>
                          <label className="field-label">
                            Intellectual Scope (powers embeddings &amp; Source
                            Scout)
                          </label>
                          <textarea
                            className="textarea-input"
                            rows={2}
                            value={topic.description}
                            disabled={saving}
                            onChange={(e) =>
                              updateDraftTopic(idx, {
                                description: e.target.value,
                              })
                            }
                          />
                        </div>

                        <div>
                          <label className="field-label">
                            Anchor Keywords (comma-separated)
                          </label>
                          <input
                            className="text-input"
                            value={topic.keywordsText}
                            disabled={saving}
                            onChange={(e) =>
                              updateDraftTopic(idx, {
                                keywordsText: e.target.value,
                              })
                            }
                          />
                        </div>

                        {topic.rationale && (
                          <div
                            style={{
                              fontSize: '0.76rem',
                              color: 'var(--ink-muted)',
                            }}
                          >
                            {topic.rationale}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>

                  {suggestedAnti.length > 0 && (
                    <label
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        gap: 8,
                        marginTop: 12,
                        fontSize: '0.8rem',
                        color: 'var(--ink-secondary)',
                        cursor: 'pointer',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={mergeAnti}
                        disabled={saving}
                        onChange={(e) => setMergeAnti(e.target.checked)}
                        style={{ marginTop: 2 }}
                      />
                      <span>
                        Merge suggested anti-interests into my global
                        anti-noise rules:{' '}
                        <strong>{suggestedAnti.join(', ')}</strong>
                      </span>
                    </label>
                  )}

                  {steeringHint && (
                    <div
                      style={{
                        marginTop: 10,
                        paddingTop: 10,
                        borderTop: '1px solid var(--border-subtle)',
                      }}
                    >
                      <label className="field-label">
                        Source Scout Steering Hint (passed automatically when
                        scouting)
                      </label>
                      <input
                        className="text-input"
                        value={steeringHint}
                        disabled={saving}
                        onChange={(e) => setSteeringHint(e.target.value)}
                      />
                    </div>
                  )}

                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      justifyContent: 'flex-end',
                      gap: 8,
                      marginTop: 14,
                    }}
                  >
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={saving || sending}
                      onClick={() => void handleSave(false)}
                    >
                      <Check size={14} />
                      <span>
                        {saving ? 'Saving…' : 'Save Topic Profile'}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={saving || sending}
                      onClick={() => void handleSave(true)}
                    >
                      <span>
                        {saving
                          ? 'Saving…'
                          : 'Save & Scout Profound Sources'}
                      </span>
                      <ArrowRight size={14} />
                    </button>
                  </div>
                </div>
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

              <div ref={chatEndRef} />
            </>
          )}
        </div>

        {llmConfigured && (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void sendMessage()
            }}
            style={{
              display: 'flex',
              gap: 8,
              alignItems: 'flex-end',
              paddingTop: 10,
              marginTop: 6,
              borderTop: '1px solid var(--border-subtle)',
            }}
          >
            <textarea
              ref={inputRef}
              id="topic-coach-input"
              className="textarea-input"
              rows={2}
              disabled={sending || saving}
              placeholder={
                messages.length === 0
                  ? 'e.g., I want to follow AI generalization and recursive self-improvement research without hype or product launches…'
                  : 'Answer the questions or ask to tweak scope, keywords, lens, or split into multiple topics…'
              }
              value={draftInput}
              onChange={(e) => setDraftInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void sendMessage()
                }
              }}
              style={{ flex: 1, minHeight: 54, resize: 'vertical' }}
            />
            <button
              id="topic-coach-send-btn"
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={sending || saving || !draftInput.trim()}
              style={{ height: 38, whiteSpace: 'nowrap' }}
            >
              {sending ? (
                <RefreshCw size={14} className="spin" />
              ) : (
                <Send size={14} />
              )}
              <span>{sending ? 'Thinking…' : 'Send'}</span>
            </button>
          </form>
        )}
      </div>
    </div>
  )
}
