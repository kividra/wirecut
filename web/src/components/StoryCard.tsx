import {
  Bookmark,
  ExternalLink,
  MessageSquare,
  ThumbsDown,
  ThumbsUp,
} from 'lucide-react'
import { memo, useState } from 'react'
import { CONTENT_KIND_META } from '@shared/metrics.ts'
import type { FeedbackValue, StoryCluster } from '@shared/types.ts'
import { getFaviconUrl, getTopicPalette } from '../topicColors.ts'
import { formatRelativeTime, getHostname } from '../utils.ts'

interface StoryCardProps {
  cluster: StoryCluster
  focused: boolean
  armedVote?: 'up' | 'down' | null
  mode: 'briefing' | 'stream'
  topicColor?: string | null
  onOpenReader: (cluster: StoryCluster) => void
  onInteract: (
    clusterId: string,
    action: {
      toggleSaved?: boolean
      feedback?: FeedbackValue
    }
  ) => void
}

export const StoryCard = memo(function StoryCard({
  cluster,
  focused,
  armedVote = null,
  mode,
  topicColor,
  onOpenReader,
  onInteract,
}: StoryCardProps) {
  const [faviconFailed, setFaviconFailed] = useState(false)
  const isUpvoted = cluster.feedback === 1
  const isSaved = Boolean(cluster.savedAt)
  const primarySource = cluster.sources[0]
  const displayName =
    primarySource?.sourceName || getHostname(cluster.canonicalUrl)
  const displaySnippet =
    mode === 'briefing'
      ? cluster.summaryTakeaway || cluster.snippet
      : cluster.snippet || cluster.summaryTakeaway

  const otherSourcesCount = Math.max(0, cluster.sources.length - 1)
  const faviconUrl = getFaviconUrl(cluster.canonicalUrl)
  const topicPalette = cluster.primaryTopicName
    ? getTopicPalette(cluster.primaryTopicName, topicColor)
    : null

  return (
    <article
      id={`story-card-${cluster.id}`}
      className={`story-card ${focused ? 'focused' : ''} ${
        cluster.readAt ? 'is-read' : ''
      }`}
      style={
        topicPalette
          ? ({ '--topic-color': topicPalette.dot } as React.CSSProperties)
          : undefined
      }
      onClick={() => onOpenReader(cluster)}
    >
      <div className="story-meta-top">
        <span className="story-source-inline">
          {faviconUrl && !faviconFailed && (
            <img
              src={faviconUrl}
              alt=""
              className="story-inline-favicon"
              loading="lazy"
              onError={() => setFaviconFailed(true)}
            />
          )}
          <span className="story-source-author">{displayName}</span>
        </span>
        <span className="meta-sep">·</span>
        <span className="story-time">
          {formatRelativeTime(cluster.publishedAt)}
        </span>
        {otherSourcesCount > 0 && (
          <>
            <span className="meta-sep">·</span>
            <span className="story-also-count">
              +{otherSourcesCount} {otherSourcesCount === 1 ? 'source' : 'sources'}
            </span>
          </>
        )}

        {cluster.primaryTopicName && topicPalette && (
          <span className="story-topic-inline">
            <span
              className="topic-dot"
              style={{ backgroundColor: topicPalette.dot }}
            />
            <span>{cluster.primaryTopicName.split(/[&,]/)[0].trim()}</span>
          </span>
        )}
      </div>

      <h2 className="story-title">{cluster.representativeTitle}</h2>

      {displaySnippet && <p className="story-snippet">{displaySnippet}</p>}

      {((cluster.signalBadges && cluster.signalBadges.length > 0) ||
        cluster.contentKind) && (
        <div
          className="signal-badge-row"
          onClick={(e) => e.stopPropagation()}
        >
          {cluster.contentKind && (
            <span
              className={`content-kind-pill content-kind-pill--${cluster.contentKind}`}
              title={`${CONTENT_KIND_META[cluster.contentKind].label}: ${CONTENT_KIND_META[cluster.contentKind].description}`}
            >
              {CONTENT_KIND_META[cluster.contentKind].shortLabel}
            </span>
          )}
          {cluster.signalBadges?.map((badge, idx) => (
            <span
              key={`${badge.kind}-${idx}`}
              className={`signal-pill signal-pill--${badge.kind}`}
              title={`${badge.label} — Measures: ${badge.meaning} Watch out: ${badge.biasWarning}`}
            >
              {badge.label}
            </span>
          ))}
        </div>
      )}

      <div className="story-action-bar" onClick={(e) => e.stopPropagation()}>
        <div className="story-action-group">
          <button
            type="button"
            className="icon-action action-comment"
            onClick={() => onOpenReader(cluster)}
            title="Read article & comments (Q)"
          >
            <MessageSquare size={15} strokeWidth={1.75} />
            {cluster.commentCount > 0 && <span>{cluster.commentCount}</span>}
          </button>

          <button
            type="button"
            id={`upvote-btn-${cluster.id}`}
            className={`icon-action action-upvote ${isUpvoted ? 'upvoted' : ''} ${
              armedVote === 'up' ? 'armed' : ''
            }`}
            title="More like this (A, then Space)"
            onClick={() =>
              onInteract(cluster.id, { feedback: isUpvoted ? 0 : 1 })
            }
          >
            <ThumbsUp size={15} strokeWidth={1.75} />
          </button>

          <button
            type="button"
            id={`less-btn-${cluster.id}`}
            className={`icon-action action-downvote ${
              armedVote === 'down' ? 'armed' : ''
            }`}
            title="Less like this (D, then Space)"
            onClick={() => onInteract(cluster.id, { feedback: -1 })}
          >
            <ThumbsDown size={15} strokeWidth={1.75} />
          </button>
        </div>

        <div className="story-action-group">
          <button
            type="button"
            id={`save-btn-${cluster.id}`}
            className={`icon-action action-bookmark ${isSaved ? 'saved' : ''}`}
            title="Bookmark (E)"
            onClick={() => onInteract(cluster.id, { toggleSaved: true })}
          >
            <Bookmark
              size={15}
              strokeWidth={1.75}
              fill={isSaved ? 'currentColor' : 'none'}
            />
          </button>

          <a
            href={cluster.canonicalUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="icon-action action-link"
            title="Open original page"
          >
            <ExternalLink size={15} strokeWidth={1.75} />
          </a>
        </div>
      </div>
    </article>
  )
})
