import {
  Compass,
  Download,
  Globe,
  Pin,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  Upload,
  VolumeX,
} from 'lucide-react'
import { useRef, useState } from 'react'
import { EPISTEMIC_ROLE_META } from '@shared/metrics.ts'
import type {
  ConnectorType,
  DiscoveredFeedCandidate,
  Source,
  SourceStatus,
  StagedSummary,
  Topic,
} from '@shared/types.ts'
import { api } from '../api.ts'
import { formatRelativeTime } from '../utils.ts'

interface SourcesManagerViewProps {
  sources: Source[]
  topics: Topic[]
  onSourcesChanged: (
    sources: Source[],
    meta?: { syncing?: boolean; stagedSummary?: StagedSummary }
  ) => void
  onOpenScout?: () => void
}

export function SourcesManagerView({
  sources,
  topics,
  onSourcesChanged,
  onOpenScout,
}: SourcesManagerViewProps) {
  const [statusFilter, setStatusFilter] = useState<'all' | SourceStatus>('all')
  const [discoverUrl, setDiscoverUrl] = useState('')
  const [discovering, setDiscovering] = useState(false)
  const [autoDiscovering, setAutoDiscovering] = useState(false)
  const [autoDiscoverMsg, setAutoDiscoverMsg] = useState<string | null>(null)
  const [discovered, setDiscovered] = useState<DiscoveredFeedCandidate[]>([])
  const [discoverError, setDiscoverError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [importingOpml, setImportingOpml] = useState(false)
  const [opmlStatus, setOpmlStatus] = useState<{
    kind: 'ok' | 'err'
    text: string
  } | null>(null)
  const [busySourceIds, setBusySourceIds] = useState<Record<string, boolean>>({})
  const opmlInputRef = useRef<HTMLInputElement | null>(null)

  const [manualConnector, setManualConnector] =
    useState<ConnectorType>('hackernews')
  const [manualName, setManualName] = useState('')
  const [manualQuery, setManualQuery] = useState('')
  const [manualTopicId, setManualTopicId] = useState<string>('')
  const [addingSource, setAddingSource] = useState(false)

  const handleAutoDiscoverNow = async () => {
    if (autoDiscovering) return
    setAutoDiscovering(true)
    setAutoDiscoverMsg(null)
    setActionError(null)
    try {
      const res = await api.runAutoDiscovery()
      onSourcesChanged(res.sources, { stagedSummary: res.stagedSummary })
      setAutoDiscoverMsg(
        res.addedCount > 0
          ? `Discovered ${res.addedCount} new semantically verified source${
              res.addedCount === 1 ? '' : 's'
            } (probed ${res.probedDomains} domains).`
          : `Probed ${res.probedDomains} domains — no higher-signal new feeds found right now.`
      )
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Auto-discovery failed'
      )
    } finally {
      setAutoDiscovering(false)
    }
  }

  const handleDiscover = async (e: React.FormEvent) => {
    e.preventDefault()
    if (discovering || !discoverUrl.trim()) return
    setDiscovering(true)
    setDiscoverError(null)
    setDiscovered([])
    try {
      const res = await api.discoverSource(discoverUrl.trim())
      if (res.candidates.length === 0) {
        setDiscoverError(
          'No clean RSS/Atom/JSON/Reddit/GitHub feed found at that URL.'
        )
      } else {
        setDiscovered(res.candidates)
      }
    } catch (err) {
      setDiscoverError(
        err instanceof Error ? err.message : 'Discovery failed'
      )
    } finally {
      setDiscovering(false)
    }
  }

  const handleSubscribeCandidate = async (c: DiscoveredFeedCandidate) => {
    if (addingSource) return
    setAddingSource(true)
    setActionError(null)
    try {
      const res = await api.addSource({
        connectorType: c.connectorType,
        name: c.name,
        urlOrQuery: c.urlOrQuery,
        siteUrl: c.siteUrl,
        status: 'pinned',
      })
      onSourcesChanged(res.sources, { syncing: true })
      setDiscovered((prev) =>
        prev.filter((item) => item.urlOrQuery !== c.urlOrQuery)
      )
      setDiscoverUrl('')
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Could not add source'
      )
    } finally {
      setAddingSource(false)
    }
  }

  const handleAddProtocolQuery = async (e: React.FormEvent) => {
    e.preventDefault()
    if (addingSource || !manualName.trim() || !manualQuery.trim()) return
    setAddingSource(true)
    setActionError(null)
    try {
      const res = await api.addSource({
        connectorType: manualConnector,
        name: manualName.trim(),
        urlOrQuery: manualQuery.trim(),
        topicId: manualTopicId || null,
        status: 'trial',
      })
      onSourcesChanged(res.sources, { syncing: true })
      setManualName('')
      setManualQuery('')
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Could not add source'
      )
    } finally {
      setAddingSource(false)
    }
  }

  const handleStatusChange = async (id: string, status: SourceStatus) => {
    if (busySourceIds[id]) return
    setBusySourceIds((prev) => ({ ...prev, [id]: true }))
    setActionError(null)
    try {
      const res = await api.setSourceStatus(id, status)
      onSourcesChanged(res.sources)
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Could not update source'
      )
    } finally {
      setBusySourceIds((prev) => {
        const next = { ...prev }
        delete next[id]
        return next
      })
    }
  }

  const handleDeleteSource = async (id: string) => {
    if (busySourceIds[id]) return
    setBusySourceIds((prev) => ({ ...prev, [id]: true }))
    setActionError(null)
    try {
      const res = await api.deleteSource(id)
      onSourcesChanged(res.sources)
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Could not delete source'
      )
    } finally {
      setBusySourceIds((prev) => {
        const next = { ...prev }
        delete next[id]
        return next
      })
    }
  }

  const counts = {
    all: sources.length,
    pinned: sources.filter((s) => s.status === 'pinned').length,
    active: sources.filter((s) => s.status === 'active').length,
    trial: sources.filter((s) => s.status === 'trial').length,
    decayed: sources.filter((s) => s.status === 'decayed').length,
    muted: sources.filter((s) => s.status === 'muted').length,
  }

  const visibleSources =
    statusFilter === 'all'
      ? sources
      : sources.filter((s) => s.status === statusFilter)

  const handleOpmlFileChange = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file || importingOpml) return
    setImportingOpml(true)
    setOpmlStatus(null)
    try {
      const xml = await file.text()
      const res = await api.importOpml(xml)
      onSourcesChanged(res.sources, { syncing: res.syncing })
      const parts = [
        `Imported ${res.imported} feed${res.imported === 1 ? '' : 's'}`,
      ]
      if (res.skipped > 0) {
        parts.push(`${res.skipped} duplicate${res.skipped === 1 ? '' : 's'} skipped`)
      }
      if (res.invalid > 0) {
        parts.push(`${res.invalid} blocked/invalid`)
      }
      if (res.syncing) {
        parts.push('fetching stories in background…')
      }
      setOpmlStatus({ kind: 'ok', text: parts.join(' · ') })
    } catch (err) {
      setOpmlStatus({
        kind: 'err',
        text: err instanceof Error ? err.message : 'OPML import failed',
      })
    } finally {
      setImportingOpml(false)
    }
  }

  return (
    <div>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
          marginBottom: 14,
        }}
      >
        <p
          style={{
            margin: 0,
            fontSize: '0.84rem',
            color: 'var(--ink-secondary)',
            flex: '1 1 260px',
          }}
        >
          New topic feeds start on <strong>Trial</strong>; upvoting promotes
          high-signal feeds to <strong>Active</strong>, while noise decays
          automatically.
        </p>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <input
            ref={opmlInputRef}
            type="file"
            accept=".opml,.xml,text/xml,application/xml"
            style={{ display: 'none' }}
            onChange={(e) => void handleOpmlFileChange(e)}
          />
          <button
            type="button"
            className="btn btn-sm"
            disabled={importingOpml}
            onClick={() => opmlInputRef.current?.click()}
            title="Import RSS/Atom subscriptions from an OPML 2.0 file"
          >
            <Upload size={13} />
            <span>{importingOpml ? 'Importing…' : 'Import OPML'}</span>
          </button>
          <a
            href="/api/sources/opml"
            download="wirecut-subscriptions.opml"
            className="btn btn-sm"
            title="Export your RSS subscriptions as an OPML 2.0 file"
            style={{ textDecoration: 'none' }}
          >
            <Download size={13} />
            <span>Export OPML</span>
          </a>
        </div>
      </div>

      {opmlStatus && (
        <div
          className="panel-card"
          style={{
            padding: '10px 14px',
            marginBottom: 14,
            fontSize: '0.82rem',
            borderColor:
              opmlStatus.kind === 'err' ? 'var(--signal-danger)' : undefined,
            color:
              opmlStatus.kind === 'err'
                ? 'var(--signal-danger)'
                : 'var(--ink-secondary)',
          }}
        >
          {opmlStatus.text}
        </div>
      )}

      {actionError && (
        <div
          className="panel-card"
          style={{
            padding: '10px 14px',
            marginBottom: 14,
            fontSize: '0.82rem',
            borderColor: 'var(--signal-danger)',
            color: 'var(--signal-danger)',
          }}
        >
          {actionError}
        </div>
      )}

      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
          marginBottom: 18,
        }}
      >
        <section className="panel-card" style={{ marginBottom: 0 }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexWrap: 'wrap',
            }}
          >
            <div>
              <h2 style={{ margin: '0 0 4px', fontSize: '0.98rem' }}>
                Autonomous Source Discovery
              </h2>
              <p
                style={{
                  margin: 0,
                  fontSize: '0.82rem',
                  color: 'var(--ink-secondary)',
                }}
              >
                Semantically matches catalog feeds, expands niche ArXiv/HN
                queries, and probes top link-graph blogs.
              </p>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {onOpenScout && (
                <button
                  id="open-web-scout-btn"
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={onOpenScout}
                  title="Use a web-search LLM to find profound primary blogs, labs, critics, Bluesky accounts, and GitHub repos across your topics"
                >
                  <Globe size={13} />
                  <span>Scout Profound Sources</span>
                </button>
              )}
              <button
                id="run-auto-discover-btn"
                type="button"
                className={`btn btn-sm ${onOpenScout ? '' : 'btn-primary'}`}
                disabled={autoDiscovering}
                onClick={() => void handleAutoDiscoverNow()}
              >
                <Sparkles size={13} />
                <span>{autoDiscovering ? 'Discovering…' : 'Local Discover'}</span>
              </button>
            </div>
          </div>
          {autoDiscoverMsg && (
            <p
              style={{
                margin: '10px 0 0',
                fontSize: '0.82rem',
                color: 'var(--signal-positive)',
              }}
            >
              {autoDiscoverMsg}
            </p>
          )}
        </section>

        <section className="panel-card" style={{ marginBottom: 0 }}>
          <h2
            style={{
              margin: '0 0 8px',
              fontSize: '0.98rem',
              display: 'flex',
              alignItems: 'center',
              gap: 7,
            }}
          >
            <Compass size={16} />
            <span>Auto-Discover Feed from Any URL</span>
          </h2>
          <p
            style={{
              margin: '0 0 12px',
              fontSize: '0.82rem',
              color: 'var(--ink-secondary)',
            }}
          >
            Paste any blog, Substack, GitHub repo, YouTube channel, Lobsters tag,
            or <code>r/subreddit</code>.
          </p>
          <form
            onSubmit={handleDiscover}
            style={{ display: 'flex', gap: 8 }}
          >
            <input
              id="discover-source-url-input"
              className="text-input"
              placeholder="https://overreacted.io or github.com/ggml-org/llama.cpp"
              value={discoverUrl}
              onChange={(e) => setDiscoverUrl(e.target.value)}
            />
            <button
              id="discover-source-btn"
              type="submit"
              className="btn btn-primary"
              disabled={discovering}
            >
              {discovering ? 'Probing…' : 'Detect'}
            </button>
          </form>

          {discoverError && (
            <p
              style={{
                color: 'var(--signal-danger)',
                fontSize: '0.81rem',
                marginTop: 10,
              }}
            >
              {discoverError}
            </p>
          )}

          {discovered.length > 0 && (
            <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
              {discovered.map((cand) => (
                <div
                  key={cand.urlOrQuery}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    padding: '8px 10px',
                    borderRadius: 6,
                    background: 'var(--bg-elevated)',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600, fontSize: '0.85rem' }}>
                      {cand.name}
                    </div>
                    <div
                      style={{
                        fontFamily: 'var(--font-mono)',
                        fontSize: '0.72rem',
                        color: 'var(--ink-muted)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {cand.connectorType} · {cand.urlOrQuery}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={addingSource}
                    onClick={() => handleSubscribeCandidate(cand)}
                  >
                    <Plus size={13} />
                    <span>Pin &amp; Sync</span>
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="panel-card" style={{ marginBottom: 0 }}>
          <h2 className="section-heading" style={{ marginBottom: 12 }}>
            Add Clean Protocol / Topic Stream
          </h2>
          <form onSubmit={handleAddProtocolQuery} className="form-grid">
            <div className="source-form-split">
              <select
                id="manual-connector-select"
                className="select-input"
                value={manualConnector}
                onChange={(e) =>
                  setManualConnector(e.target.value as ConnectorType)
                }
              >
                <option value="hackernews">Hacker News</option>
                <option value="lobsters">Lobsters</option>
                <option value="reddit">Reddit</option>
                <option value="github">GitHub</option>
                <option value="bluesky">Bluesky</option>
                <option value="arxiv">ArXiv</option>
                <option value="rss">RSS URL</option>
              </select>
              <input
                id="manual-source-name"
                className="text-input"
                placeholder="Display label (e.g. HN: WebAssembly)"
                value={manualName}
                onChange={(e) => setManualName(e.target.value)}
                required
              />
            </div>

            <div className="source-form-split source-form-split--reverse">
              <input
                id="manual-source-query"
                className="text-input"
                placeholder={
                  manualConnector === 'hackernews'
                    ? 'search:wasm OR webassembly'
                    : manualConnector === 'lobsters'
                    ? 'tag:wasm'
                    : manualConnector === 'reddit'
                    ? 'r/rust'
                    : manualConnector === 'arxiv'
                    ? 'cat:cs.PL'
                    : 'Query or feed URL'
                }
                value={manualQuery}
                onChange={(e) => setManualQuery(e.target.value)}
                required
              />
              <select
                className="select-input"
                value={manualTopicId}
                onChange={(e) => setManualTopicId(e.target.value)}
              >
                <option value="">Any Topic</option>
                {topics.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="form-actions-end">
              <button
                id="add-protocol-stream-btn"
                type="submit"
                className="btn btn-sm"
                disabled={addingSource}
              >
                <Plus size={13} />
                <span>Add on Trial &amp; Fetch</span>
              </button>
            </div>
          </form>
        </section>
      </div>

      <div className="filter-strip">
        <div className="chip-group">
          {(
            [
              ['all', `All (${counts.all})`],
              ['pinned', `Pinned (${counts.pinned})`],
              ['active', `Active (${counts.active})`],
              ['trial', `Trial (${counts.trial})`],
              ['decayed', `Decayed (${counts.decayed})`],
              ['muted', `Muted (${counts.muted})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`filter-chip ${statusFilter === key ? 'active' : ''}`}
              aria-pressed={statusFilter === key}
              onClick={() => setStatusFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {visibleSources.length === 0 && (
          <div className="panel-card" style={{ textAlign: 'center', padding: '24px 18px' }}>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>
              No {statusFilter === 'all' ? '' : `${statusFilter} `}sources
            </div>
            <p className="section-subcopy" style={{ margin: 0 }}>
              {statusFilter === 'all'
                ? 'Paste a URL, import OPML, or click Scout Profound Sources to add feeds.'
                : 'Switch status tabs above or scout new feeds to populate this bucket.'}
            </p>
          </div>
        )}

        {visibleSources.map((s) => {
          const scopedTopic = s.topicId
            ? topics.find((t) => t.id === s.topicId)
            : null
          const trustPct = Math.round(s.trustScore * 100)
          const isBusy = Boolean(busySourceIds[s.id])
          return (
            <article key={s.id} className="panel-card source-card">
              <div className="source-card-header">
                <div className="source-card-title-row">
                  <span className={`status-pill status-${s.status}`}>
                    {s.status}
                  </span>
                  <span className="source-card-name">{s.name}</span>
                  <span className="kbd-hint">{s.connectorType}</span>
                  {s.scoutMeta && (
                    <span
                      className="kbd-hint"
                      title={`${s.scoutMeta.rationale}\nBias: ${s.scoutMeta.knownBias}`}
                      style={{ color: EPISTEMIC_ROLE_META[s.scoutMeta.epistemicRole].color }}
                    >
                      {EPISTEMIC_ROLE_META[s.scoutMeta.epistemicRole].label}
                    </span>
                  )}
                </div>

                <div
                  className="source-card-trust"
                  title={`Trust score: ${trustPct}%`}
                >
                  <div className="source-card-trust-label">
                    trust {trustPct}%
                  </div>
                  <div className="trust-meter">
                    <div
                      className="trust-fill"
                      style={{ width: `${trustPct}%` }}
                    />
                  </div>
                </div>
              </div>

              {s.scoutMeta && (
                <div className="source-card-scout-note">
                  {s.scoutMeta.blindspotCovered}
                  {s.scoutMeta.verifiedPostsPerMonth
                    ? ` · ~${s.scoutMeta.verifiedPostsPerMonth}/mo`
                    : ''}
                  {s.scoutMeta.verifiedAvgWords
                    ? ` · ~${s.scoutMeta.verifiedAvgWords}w`
                    : ''}
                </div>
              )}

              <div className="source-card-meta">
                <span style={{ overflowWrap: 'anywhere' }}>{s.urlOrQuery}</span>
                {s.lastFetchedAt && (
                  <span style={{ whiteSpace: 'nowrap' }}>
                    · synced {formatRelativeTime(s.lastFetchedAt)}
                  </span>
                )}
                {s.stats.itemsFetched > 0 && (
                  <span style={{ whiteSpace: 'nowrap' }}>
                    · {s.stats.itemsFetched} items
                  </span>
                )}
                {s.stats.lastError && (
                  <span style={{ color: 'var(--signal-danger)' }}>
                    · {s.stats.lastError}
                  </span>
                )}
              </div>

              <div className="source-card-footer">
                {scopedTopic && (
                  <span className="topic-keyword-chip">{scopedTopic.name}</span>
                )}

                <div className="source-card-actions">
                  {s.status !== 'pinned' && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={isBusy}
                      title="Pin source permanently"
                      onClick={() => void handleStatusChange(s.id, 'pinned')}
                    >
                      <Pin size={13} />
                      <span>Pin</span>
                    </button>
                  )}
                  {(s.status === 'decayed' ||
                    s.status === 'muted' ||
                    s.status === 'pinned') && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={isBusy}
                      onClick={() => void handleStatusChange(s.id, 'trial')}
                      title="Put source on Trial"
                    >
                      <RotateCcw size={13} />
                      <span>Trial</span>
                    </button>
                  )}
                  {s.status !== 'muted' && (
                    <button
                      type="button"
                      className="icon-btn"
                      disabled={isBusy}
                      title="Mute source"
                      aria-label={`Mute ${s.name}`}
                      onClick={() => void handleStatusChange(s.id, 'muted')}
                    >
                      <VolumeX size={15} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn danger"
                    disabled={isBusy}
                    title="Delete source"
                    aria-label={`Delete ${s.name}`}
                    onClick={() => void handleDeleteSource(s.id)}
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              </div>
            </article>
          )
        })}
      </div>
    </div>
  )
}
