import {
  Bookmark,
  ExternalLink,
  MessageSquare,
  RefreshCw,
  ThumbsDown,
  ThumbsUp,
  X,
} from 'lucide-react'
import { useEffect } from 'react'
import type {
  CleanArticleResponse,
  FeedbackValue,
  StoryCluster,
} from '@shared/types.ts'
import { getTopicPalette } from '../topicColors.ts'
import { formatRelativeTime, getHostname } from '../utils.ts'

interface ReaderDrawerProps {
  cluster: StoryCluster
  article: CleanArticleResponse | null
  loading: boolean
  error?: string | null
  disableEscape?: boolean
  topicColor?: string | null
  onClose: () => void
  onRefreshExtract: () => void
  onInteract: (
    clusterId: string,
    action: { toggleSaved?: boolean; feedback?: FeedbackValue }
  ) => void
}

export function ReaderDrawer({
  cluster,
  article,
  loading,
  error = null,
  disableEscape = false,
  topicColor,
  onClose,
  onRefreshExtract,
  onInteract,
}: ReaderDrawerProps) {
  useEffect(() => {
    if (disableEscape) return
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [disableEscape, onClose])

  const isUpvoted = cluster.feedback === 1
  const isSaved = Boolean(cluster.savedAt)

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside
        id="clean-reader-drawer"
        className="reader-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Clean Article Reader"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="reader-toolbar">
          <div className="reader-toolbar-left">
            <button
              type="button"
              id="reader-close-btn"
              className="btn btn-ghost btn-sm"
              onClick={onClose}
            >
              <X size={15} />
              <span>Close</span>
              <span className="kbd-hint">Esc</span>
            </button>
          </div>

          <div className="reader-toolbar-actions">
            <button
              type="button"
              className={`btn btn-sm ${isUpvoted ? 'btn-primary' : ''}`}
              onClick={() =>
                onInteract(cluster.id, { feedback: isUpvoted ? 0 : 1 })
              }
              title="More like this"
            >
              <ThumbsUp size={13} />
              <span>Helpful</span>
            </button>

            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                onInteract(cluster.id, { feedback: -1 })
                onClose()
              }}
              title="Less like this"
            >
              <ThumbsDown size={13} />
              <span>Less</span>
            </button>

            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onInteract(cluster.id, { toggleSaved: true })}
            >
              <Bookmark size={13} fill={isSaved ? 'currentColor' : 'none'} />
              <span>{isSaved ? 'Saved' : 'Save'}</span>
            </button>

            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onRefreshExtract}
              disabled={loading}
              title="Re-fetch clean article & comments"
              aria-label="Re-fetch clean article and comments"
            >
              <RefreshCw size={13} className={loading ? 'spin' : ''} />
            </button>

            <a
              id="reader-open-original-link"
              href={cluster.canonicalUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-primary btn-sm"
              style={{ textDecoration: 'none' }}
            >
              <span>Original</span>
              <ExternalLink size={13} />
            </a>
          </div>
        </div>

        <div className="reader-scroll">
          {cluster.primaryTopicName && (() => {
            const p = getTopicPalette(cluster.primaryTopicName, topicColor)
            return (
              <span
                className="story-topic-pill story-topic-pill--tinted"
                style={{ '--topic-color': p.dot } as React.CSSProperties}
              >
                <span className="topic-dot" style={{ backgroundColor: p.dot }} />
                <span>{cluster.primaryTopicName}</span>
              </span>
            )
          })()}

          <h1 className="reader-headline">
            {article?.title || cluster.representativeTitle}
          </h1>

          <div className="reader-byline">
            {[
              article?.siteName || getHostname(cluster.canonicalUrl),
              article?.byline || cluster.author
                ? `by ${article?.byline || cluster.author}`
                : null,
              formatRelativeTime(cluster.publishedAt),
              article && !article.extractionFallback
                ? `${article.readingTimeMinutes} min read (${article.wordCount} words)`
                : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </div>

          {cluster.sources.length > 0 && (
            <div className="source-badges" style={{ marginBottom: 22 }}>
              {cluster.sources.map((s) => (
                <a
                  key={s.itemId}
                  href={s.commentsUrl || s.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="source-badge"
                  style={{ textDecoration: 'none' }}
                >
                  {s.sourceName}
                  {s.scorePoints > 0 ? ` · ${s.scorePoints} pts` : ''}
                  {s.commentCount > 0 ? ` · ${s.commentCount} comments` : ''}
                  <ExternalLink size={11} />
                </a>
              ))}
            </div>
          )}

          {loading ? (
            <div style={{ padding: '36px 0', color: 'var(--ink-muted)' }}>
              Extracting distraction-free article &amp; community threads…
            </div>
          ) : error && !article ? (
            <div
              className="panel-card"
              style={{
                padding: '16px 18px',
                borderColor: 'var(--signal-danger)',
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              <div style={{ fontSize: '0.86rem', color: 'var(--signal-danger)' }}>
                {error}
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={onRefreshExtract}
                >
                  <RefreshCw size={13} />
                  <span>Retry Extraction</span>
                </button>
                <a
                  href={cluster.canonicalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-primary btn-sm"
                  style={{ textDecoration: 'none' }}
                >
                  <span>Open Original Page</span>
                  <ExternalLink size={13} />
                </a>
              </div>
            </div>
          ) : article ? (
            <>
              {article.extractionFallback && (
                <div
                  className="panel-card"
                  style={{
                    padding: '12px 16px',
                    marginBottom: 20,
                    fontSize: '0.84rem',
                    color: 'var(--ink-secondary)',
                  }}
                >
                  Showing feed summary preview. For interactive widgets or gated
                  media, open the{' '}
                  <a
                    href={cluster.canonicalUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    original source page ↗
                  </a>
                  .
                </div>
              )}

              <div
                className="reader-prose"
                dangerouslySetInnerHTML={{ __html: article.cleanHtml }}
              />

              {article.discussions.length > 0 && (
                <section className="discussions-section">
                  <h3
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      margin: '0 0 16px',
                      fontSize: '1rem',
                    }}
                  >
                    <MessageSquare size={16} />
                    <span>
                      Top Community Comments ({article.discussions.length})
                    </span>
                  </h3>

                  {article.discussions.map((c) => (
                    <div key={c.id} className="comment-card">
                      <div className="comment-header">
                        <span>
                          <strong>{c.author}</strong> · {c.sourceLabel}
                          {c.score !== undefined && c.score > 0
                            ? ` · ${c.score} pts`
                            : ''}
                        </span>
                        {c.permalink && (
                          <a
                            href={c.permalink}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            thread ↗
                          </a>
                        )}
                      </div>
                      <div
                        className="comment-body"
                        dangerouslySetInnerHTML={{ __html: c.bodyHtml }}
                      />

                      {c.replies.length > 0 && (
                        <div className="comment-replies">
                          {c.replies.map((r) => (
                            <div key={r.id}>
                              <div className="comment-header">
                                <span>
                                  <strong>{r.author}</strong>
                                </span>
                              </div>
                              <div
                                className="comment-body"
                                dangerouslySetInnerHTML={{ __html: r.bodyHtml }}
                              />
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </section>
              )}
            </>
          ) : null}
        </div>
      </aside>
    </div>
  )
}
