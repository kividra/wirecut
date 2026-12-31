import {
  ALL_CONTENT_KINDS,
  LENS_SIGNAL_WEIGHTS,
  SIGNAL_DEFINITIONS,
} from '../../shared/metrics.ts'
import type {
  ConnectorType,
  ContentKind,
  ResolvedReaderLens,
  SignalBadge,
} from '../../shared/types.ts'
import type { PeerReviewTier } from '../connectors/community.ts'

const VALID_CONTENT_KIND_SET = new Set<string>(ALL_CONTENT_KINDS)

export interface RawItemSignalRow {
  connectorType: ConnectorType | string
  sourceName: string
  scorePoints: number
  commentCount: number
  rawMetaJson: string | null
}

export interface ExtractedClusterSignals {
  peerReviewTier: PeerReviewTier | null
  peerReviewVenue: string | null
  peerReviewScore: number
  venueCallLabel: string | null
  venueCallScore: number
  forumName: string | null
  forumKarma: number
  socialEngagement: number
  editorialSource: string | null
  specialistScore: number
  hfUpvotes: number
  githubStars: number
  orgName: string | null
  practitionerScore: number
  communityPoints: number
  communityComments: number
  communitySourceLabel: string | null
  generalistScore: number
  multiSourceBonus: number
  explicitContentKind: ContentKind | null
  isUnvettedPreprint: boolean
  hasExternalSignal: boolean
}

const PEER_TIER_RANK: Record<PeerReviewTier, number> = {
  under_review: 1,
  accepted: 2,
  spotlight: 3,
  oral: 4,
}

const PEER_TIER_SCORE: Record<PeerReviewTier, number> = {
  under_review: 1.0,
  accepted: 2.1,
  spotlight: 2.6,
  oral: 3.1,
}

function formatCompactCount(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(Math.round(n))
}

/**
 * Extracts distinct, non-conflated signal dimensions from all items belonging to a cluster.
 * Works identically across any domain and keeps community discussion, builder adoption,
 * social shares, peer-reviewed metadata, and multi-source corroboration transparently separated.
 */
export function extractClusterSignals(
  items: RawItemSignalRow[],
  sourceCount: number
): ExtractedClusterSignals {
  let peerReviewTier: PeerReviewTier | null = null
  let peerReviewVenue: string | null = null
  let venueCallLabel: string | null = null
  let forumName: string | null = null
  let forumKarma = 0
  let socialEngagement = 0
  let editorialSource: string | null = null
  let hfUpvotes = 0
  let githubStars = 0
  let orgName: string | null = null
  let communityPoints = 0
  let communityComments = 0
  let communitySourceLabel: string | null = null
  let explicitContentKind: ContentKind | null = null
  let hasExplicitUnvettedPreprint = false
  let hasAnyNonArxiv = false

  for (const row of items) {
    let meta: Record<string, unknown> = {}
    if (row.rawMetaJson) {
      try {
        const parsed = JSON.parse(row.rawMetaJson)
        if (parsed && typeof parsed === 'object') {
          meta = parsed as Record<string, unknown>
        }
      } catch {
        // ignore malformed metadata
      }
    }

    const kind = typeof meta.signalKind === 'string' ? meta.signalKind : ''
    const cType = String(row.connectorType ?? '')
    if (cType !== 'arxiv') hasAnyNonArxiv = true

    if (
      typeof meta.contentKind === 'string' &&
      !explicitContentKind &&
      VALID_CONTENT_KIND_SET.has(meta.contentKind)
    ) {
      explicitContentKind = meta.contentKind as ContentKind
    }

    if (kind === 'venue_call') {
      const label =
        typeof meta.venue === 'string' && meta.venue.trim()
          ? meta.venue.trim()
          : 'Open Call'
      if (!venueCallLabel) venueCallLabel = label
    }

    if (kind === 'peer_review' || typeof meta.peerReviewTier === 'string') {
      const tier = meta.peerReviewTier as PeerReviewTier
      const venue = typeof meta.venue === 'string' ? meta.venue : null
      if (
        tier &&
        PEER_TIER_RANK[tier] &&
        (!peerReviewTier || PEER_TIER_RANK[tier] > PEER_TIER_RANK[peerReviewTier])
      ) {
        peerReviewTier = tier
        peerReviewVenue = venue
      }
    }

    if (kind === 'specialist_endorsement') {
      const karma = Number(meta.forumKarma ?? 0)
      if (karma > forumKarma) {
        forumKarma = karma
        forumName =
          typeof meta.forumName === 'string' ? meta.forumName : row.sourceName
      }
      if (typeof meta.editorialSource === 'string' && !editorialSource) {
        editorialSource = meta.editorialSource
      }
    }

    if (cType === 'bluesky') {
      socialEngagement = Math.max(
        socialEngagement,
        Number(row.scorePoints ?? 0) + Number(row.commentCount ?? 0) * 1.5
      )
    }

    if (
      kind === 'practitioner_adoption' ||
      typeof meta.hfUpvotes === 'number' ||
      typeof meta.githubStars === 'number'
    ) {
      hfUpvotes = Math.max(hfUpvotes, Number(meta.hfUpvotes ?? 0))
      githubStars = Math.max(githubStars, Number(meta.githubStars ?? 0))
      if (typeof meta.orgName === 'string' && meta.orgName && !orgName) {
        orgName = meta.orgName
      }
    }

    if (cType === 'github' && row.scorePoints > 0) {
      githubStars = Math.max(githubStars, Math.round(row.scorePoints * 5))
    }

    if (
      kind === 'generalist_discussion' ||
      cType === 'hackernews' ||
      cType === 'lobsters' ||
      cType === 'reddit'
    ) {
      const pts = Number(meta.hnPoints ?? row.scorePoints ?? 0)
      const cmts = Number(meta.hnComments ?? row.commentCount ?? 0)
      if (pts + cmts * 0.5 >= communityPoints + communityComments * 0.5) {
        communityPoints = Math.max(communityPoints, pts)
        communityComments = Math.max(communityComments, cmts)
        communitySourceLabel =
          cType === 'lobsters'
            ? 'Lobsters'
            : cType === 'reddit'
            ? 'Reddit'
            : 'HN'
      }
    }

    if (kind === 'unvetted_preprint') {
      hasExplicitUnvettedPreprint = true
    }
  }

  const peerReviewScore = peerReviewTier ? PEER_TIER_SCORE[peerReviewTier] : 0
  const venueCallScore = venueCallLabel ? 1.5 : 0
  const forumScore = forumKarma > 0 ? Math.log1p(forumKarma) * 0.6 : 0
  const socialScore =
    socialEngagement > 0 ? Math.log1p(socialEngagement) * 0.5 : 0
  const editorialScore = editorialSource ? 1.2 : 0
  const specialistScore = Math.max(forumScore, socialScore, editorialScore)
  const practitionerScore =
    hfUpvotes > 0 || githubStars > 0
      ? Math.log1p(hfUpvotes) * 0.55 + Math.log1p(githubStars) * 0.3
      : 0
  const generalistScore =
    communityPoints > 0 || communityComments > 0
      ? Math.log1p(communityPoints + communityComments * 0.6) * 0.5
      : 0
  const multiSourceBonus = Math.max(0, sourceCount - 1) * 1.15

  const hasExternalSignal =
    peerReviewScore > 0 ||
    venueCallScore > 0 ||
    specialistScore > 0 ||
    practitionerScore > 0 ||
    generalistScore > 0 ||
    sourceCount > 1

  const isUnvettedPreprint =
    !hasExternalSignal &&
    (hasExplicitUnvettedPreprint || (!hasAnyNonArxiv && items.length > 0))

  return {
    peerReviewTier,
    peerReviewVenue,
    peerReviewScore,
    venueCallLabel,
    venueCallScore,
    forumName,
    forumKarma,
    socialEngagement,
    editorialSource,
    specialistScore,
    hfUpvotes,
    githubStars,
    orgName,
    practitionerScore,
    communityPoints,
    communityComments,
    communitySourceLabel,
    generalistScore,
    multiSourceBonus,
    explicitContentKind,
    isUnvettedPreprint,
    hasExternalSignal,
  }
}

/**
 * Combines distinct signal dimensions strictly according to the topic's active Lens,
 * optionally applying time-decayed momentum (X.com-style continuous velocity) so breaking
 * items with fast early traction rise naturally and yield as they age.
 */
export function computeLensWeightedSignal(
  signals: ExtractedClusterSignals,
  lens: ResolvedReaderLens,
  ageHours?: number
): number {
  const w = LENS_SIGNAL_WEIGHTS[lens]
  const rawDynamic =
    signals.generalistScore * w.generalistDiscussion +
    signals.practitionerScore * w.practitionerAdoption +
    signals.specialistScore * w.specialistEndorsement
  const staticStructural =
    signals.peerReviewScore * w.peerReview +
    signals.venueCallScore * Math.max(0.6, w.peerReview) +
    signals.multiSourceBonus

  if (ageHours === undefined || !Number.isFinite(ageHours)) {
    return rawDynamic + staticStructural
  }
  // Smooth continuous velocity factor: strong boost for fresh 0-24h momentum, gentle taper afterward
  const velocityFactor = 1.65 / Math.pow(Math.max(0, ageHours) / 18 + 1, 0.45)
  return rawDynamic * velocityFactor + staticStructural
}

/**
 * Builds self-explaining provenance badges for the UI so users always see
 * WHICH metric fired, WHAT it measures, and WHAT its selection bias is.
 */
export function buildClusterSignalBadges(
  signals: ExtractedClusterSignals,
  sourceCount: number
): SignalBadge[] {
  const badges: SignalBadge[] = []

  if (signals.peerReviewVenue && signals.peerReviewTier) {
    const def = SIGNAL_DEFINITIONS.peer_review
    badges.push({
      kind: 'peer_review',
      label: signals.peerReviewVenue,
      meaning: def.measures,
      biasWarning: def.biasWarning,
    })
  }

  if (signals.venueCallLabel) {
    const def = SIGNAL_DEFINITIONS.venue_call
    badges.push({
      kind: 'venue_call',
      label: signals.venueCallLabel,
      meaning: def.measures,
      biasWarning: def.biasWarning,
    })
  }

  if (signals.forumKarma > 0 && signals.forumName) {
    const def = SIGNAL_DEFINITIONS.specialist_endorsement
    badges.push({
      kind: 'specialist_endorsement',
      label: `${signals.forumName} ${signals.forumKarma}`,
      meaning: def.measures,
      biasWarning: def.biasWarning,
    })
  } else if (signals.socialEngagement >= 5) {
    const def = SIGNAL_DEFINITIONS.specialist_endorsement
    badges.push({
      kind: 'specialist_endorsement',
      label: `Bluesky ${formatCompactCount(signals.socialEngagement)}`,
      meaning: def.measures,
      biasWarning: def.biasWarning,
    })
  } else if (signals.editorialSource) {
    const def = SIGNAL_DEFINITIONS.specialist_endorsement
    const shortBlog = signals.editorialSource.split(/[—(]/)[0].trim()
    badges.push({
      kind: 'specialist_endorsement',
      label: shortBlog,
      meaning: def.measures,
      biasWarning: def.biasWarning,
    })
  }

  if (signals.hfUpvotes > 0 || signals.githubStars >= 10) {
    const def = SIGNAL_DEFINITIONS.practitioner_adoption
    const parts: string[] = []
    if (signals.hfUpvotes > 0) parts.push(`HF ${signals.hfUpvotes}↑`)
    if (signals.githubStars >= 10) {
      parts.push(`${formatCompactCount(signals.githubStars)}★`)
    }
    if (signals.orgName) {
      parts.unshift(signals.orgName)
    }
    badges.push({
      kind: 'practitioner_adoption',
      label: parts.join(' · '),
      meaning: def.measures,
      biasWarning: def.biasWarning,
    })
  }

  if (signals.communityPoints > 0) {
    const def = SIGNAL_DEFINITIONS.generalist_discussion
    const prefix = signals.communitySourceLabel ?? 'HN'
    badges.push({
      kind: 'generalist_discussion',
      label: `${prefix} ${formatCompactCount(signals.communityPoints)} pts`,
      meaning: def.measures,
      biasWarning: def.biasWarning,
    })
  }

  if (sourceCount > 1) {
    const def = SIGNAL_DEFINITIONS.multi_source
    badges.push({
      kind: 'multi_source',
      label: `${sourceCount} sources`,
      meaning: def.measures,
      biasWarning: def.biasWarning,
    })
  }

  if (signals.isUnvettedPreprint) {
    const def = SIGNAL_DEFINITIONS.unvetted_preprint
    badges.push({
      kind: 'unvetted_preprint',
      label: 'Preprint',
      meaning: def.measures,
      biasWarning: def.biasWarning,
    })
  }

  return badges
}

const OPPORTUNITY_TITLE_RE =
  /^\[(CFP|Challenge|Opportunity|Grant|Fellowship)\b|\b(call for papers|call for proposals|cfp|fellowship|research residency|research grant|workshop on|challenge track|scholarship|rfp|prize|postdoc|open call)\b/i

const RELEASE_TITLE_RE =
  /\b(released?|releasing|introducing|announcing|open[- ]?sourc(?:e|ed|ing)|v\d+\.\d+|changelog|sdk|cli|benchmark|framework|library|package)\b/i

const POLICY_TITLE_RE =
  /\b(policy|regulation|antitrust|legislation|executive order|treaty|lawsuit|tariff|central bank|federal reserve|acquisition|earnings|ipo)\b/i

/**
 * Classifies any cluster into one of Wirecut's domain-agnostic content kinds
 * purely from URL structure, connector type, and neutral title patterns.
 */
export function classifyClusterContentKind(
  title: string,
  canonicalUrl: string,
  items: RawItemSignalRow[],
  signals: ExtractedClusterSignals
): ContentKind {
  if (signals.explicitContentKind) return signals.explicitContentKind
  if (signals.venueCallLabel || OPPORTUNITY_TITLE_RE.test(title)) {
    return 'opportunity'
  }

  let host = ''
  try {
    host = new URL(canonicalUrl).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    // ignore invalid URL
  }

  const isAcademicHost =
    host === 'arxiv.org' ||
    host === 'openreview.net' ||
    host === 'aclanthology.org' ||
    host === 'proceedings.mlr.press' ||
    host === 'biorxiv.org' ||
    host === 'medrxiv.org' ||
    host === 'ssrn.com' ||
    host === 'doi.org' ||
    host === 'nature.com' ||
    host === 'science.org'

  if (
    isAcademicHost ||
    signals.peerReviewTier !== null ||
    /^\[paper\]/i.test(title)
  ) {
    return 'paper'
  }

  const connectors = new Set(items.map((i) => String(i.connectorType ?? '')))

  if (
    host === 'github.com' ||
    host === 'gitlab.com' ||
    host === 'npmjs.com' ||
    host === 'pypi.org' ||
    host === 'crates.io' ||
    connectors.has('github') ||
    RELEASE_TITLE_RE.test(title)
  ) {
    return 'release'
  }

  if (POLICY_TITLE_RE.test(title)) {
    return 'industry_policy'
  }

  if (
    host === 'news.ycombinator.com' ||
    host === 'lobste.rs' ||
    host === 'reddit.com' ||
    host === 'bsky.app' ||
    /^(ask hn|tell hn|show hn):/i.test(title)
  ) {
    return 'discussion'
  }

  if (connectors.has('rss')) {
    return 'essay'
  }

  if (
    connectors.has('hackernews') ||
    connectors.has('lobsters') ||
    connectors.has('reddit') ||
    connectors.has('bluesky')
  ) {
    return 'discussion'
  }

  return 'essay'
}
