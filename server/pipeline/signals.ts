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
  editorialSource: string | null
  curatorNames: string[]
  specialistScore: number
  hfUpvotes: number
  githubStars: number
  orgName: string | null
  practitionerScore: number
  hnPoints: number
  hnComments: number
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
  under_review: 1.15,
  accepted: 2.35,
  spotlight: 2.95,
  oral: 3.6,
}

function formatCompactCount(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(Math.round(n))
}

/**
 * Extracts distinct, non-conflated signal dimensions from all items belonging to a cluster.
 * Keeps Peer Review, Specialist & Curator Endorsement, Practitioner Adoption (HF/GitHub), and
 * Generalist Discussion (HN/Lobsters/Reddit) strictly separate.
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
  let editorialSource: string | null = null
  const curatorSet = new Set<string>()
  let hfUpvotes = 0
  let githubStars = 0
  let orgName: string | null = null
  let hnPoints = 0
  let hnComments = 0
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
          : 'Venue Call'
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
      if (meta.curatorCited === true) {
        const cName =
          typeof meta.curatorName === 'string' && meta.curatorName.trim()
            ? meta.curatorName.trim()
            : typeof meta.editorialSource === 'string' &&
              meta.editorialSource.trim()
            ? meta.editorialSource.trim()
            : row.sourceName
        curatorSet.add(cName)
      }
      if (typeof meta.editorialSource === 'string' && !editorialSource) {
        editorialSource = meta.editorialSource
      }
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
      // GitHub repo discovery items represent practitioner tool adoption
      githubStars = Math.max(githubStars, Math.round(row.scorePoints * 5))
    }

    if (
      kind === 'generalist_discussion' ||
      cType === 'hackernews' ||
      cType === 'lobsters' ||
      cType === 'reddit'
    ) {
      hnPoints = Math.max(
        hnPoints,
        Number(meta.hnPoints ?? row.scorePoints ?? 0)
      )
      hnComments = Math.max(
        hnComments,
        Number(meta.hnComments ?? row.commentCount ?? 0)
      )
    }

    if (kind === 'unvetted_preprint') {
      hasExplicitUnvettedPreprint = true
    }
  }

  const curatorNames = Array.from(curatorSet)
  const peerReviewScore = peerReviewTier ? PEER_TIER_SCORE[peerReviewTier] : 0
  const venueCallScore = venueCallLabel ? 1.85 : 0
  const curatorScore =
    curatorNames.length > 0 ? 2.65 + (curatorNames.length - 1) * 1.15 : 0
  const forumScore = forumKarma > 0 ? Math.log1p(forumKarma) * 0.65 : 0
  const editorialScore = editorialSource ? 1.7 : 0
  const specialistScore = Math.max(curatorScore, forumScore, editorialScore)
  const practitionerScore =
    hfUpvotes > 0 || githubStars > 0
      ? Math.log1p(hfUpvotes) * 0.55 + Math.log1p(githubStars) * 0.25
      : 0
  const generalistScore =
    hnPoints > 0 || hnComments > 0
      ? Math.log1p(hnPoints + hnComments * 0.5) * 0.45
      : 0
  const multiSourceBonus = Math.max(0, sourceCount - 1) * 1.1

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
    editorialSource,
    curatorNames,
    specialistScore,
    hfUpvotes,
    githubStars,
    orgName,
    practitionerScore,
    hnPoints,
    hnComments,
    generalistScore,
    multiSourceBonus,
    explicitContentKind,
    isUnvettedPreprint,
    hasExternalSignal,
  }
}

/**
 * Combines distinct signal dimensions strictly according to the topic's active Reader Lens:
 * - Researcher lens prioritizes Peer Review + Specialist Endorsement and discounts HF upvotes/GitHub stars.
 * - AI Engineer lens prioritizes HF upvotes + GitHub stars + HN engineering discussion.
 */
export function computeLensWeightedSignal(
  signals: ExtractedClusterSignals,
  lens: ResolvedReaderLens
): number {
  const w = LENS_SIGNAL_WEIGHTS[lens]
  return (
    signals.peerReviewScore * w.peerReview +
    signals.venueCallScore * Math.max(0.65, w.peerReview) +
    signals.specialistScore * w.specialistEndorsement +
    signals.practitionerScore * w.practitionerAdoption +
    signals.generalistScore * w.generalistDiscussion +
    signals.multiSourceBonus
  )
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

  if (signals.curatorNames.length > 0) {
    const def = SIGNAL_DEFINITIONS.specialist_endorsement
    const label =
      signals.curatorNames.length === 1
        ? `Cited by ${signals.curatorNames[0]}`
        : `Curated by ${signals.curatorNames.slice(0, 2).join(' + ')}${
            signals.curatorNames.length > 2
              ? ` +${signals.curatorNames.length - 2}`
              : ''
          }`
    badges.push({
      kind: 'specialist_endorsement',
      label,
      meaning: def.measures,
      biasWarning: def.biasWarning,
    })
  } else if (signals.forumKarma > 0 && signals.forumName) {
    const def = SIGNAL_DEFINITIONS.specialist_endorsement
    const shortForum =
      signals.forumName === 'Alignment Forum'
        ? 'AF'
        : signals.forumName === 'LessWrong'
        ? 'LW'
        : signals.forumName
    badges.push({
      kind: 'specialist_endorsement',
      label: `${shortForum} Karma ${signals.forumKarma}`,
      meaning: def.measures,
      biasWarning: def.biasWarning,
    })
  } else if (signals.editorialSource) {
    const def = SIGNAL_DEFINITIONS.specialist_endorsement
    const shortBlog = signals.editorialSource.split(/[—(]/)[0].trim()
    badges.push({
      kind: 'specialist_endorsement',
      label: `Curated · ${shortBlog}`,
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

  if (signals.hnPoints > 0) {
    const def = SIGNAL_DEFINITIONS.generalist_discussion
    badges.push({
      kind: 'generalist_discussion',
      label: `HN ${signals.hnPoints} pts`,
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
      label: 'Unvetted preprint',
      meaning: def.measures,
      biasWarning: def.biasWarning,
    })
  }

  return badges
}

const OPPORTUNITY_TITLE_RE =
  /^\[(CFP|Challenge|Opportunity|Grant|Fellowship)\b|\b(call for papers|cfp|fellowship|research residency|research grant|workshop on|challenge track|submission policies|scholarship|rfp|prize|postdoc|phd position|internship program|open call)\b/i

const INDUSTRY_POLICY_HOSTS = new Set([
  'openai.com',
  'anthropic.com',
  'deepmind.google',
  'epoch.ai',
  'technologyreview.com',
  'importai.substack.com',
  '80000hours.org',
])

const ESSAY_BLOG_HOSTS = new Set([
  'bair.berkeley.edu',
  'lilianweng.github.io',
  'interconnects.ai',
  'magazine.sebastianraschka.com',
  'thegradient.pub',
  'nlp.elvissaravia.com',
  'turingpost.com',
  'mail.bycloud.ai',
  'dwarkesh.com',
  'metr.org',
  'blog.iclr.cc',
  'blog.neurips.cc',
  'distill.pub',
  'transformer-circuits.pub',
  'simonwillison.net',
  'karpathy.bearblog.dev',
  'colah.github.io',
])

const RELEASE_HOSTS = new Set(['github.com', 'huggingface.co'])

function extractHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase()
  } catch {
    return ''
  }
}

/**
 * Classifies a cluster into a clear, user-filterable ContentKind so feeds can
 * balance primary research papers against opportunities, essays, releases,
 * community debates, and lab/policy shifts without distorting relevance scores.
 */
export function classifyClusterContentKind(
  title: string,
  canonicalUrl: string,
  items: RawItemSignalRow[],
  signals: ExtractedClusterSignals
): ContentKind {
  const host = extractHost(canonicalUrl)
  const isPaperUrlOrPrefix =
    title.startsWith('[Paper]') ||
    host === 'arxiv.org' ||
    (host === 'openreview.net' && canonicalUrl.includes('/forum')) ||
    Boolean(signals.peerReviewTier) ||
    signals.isUnvettedPreprint

  // 1. Official venue calls & opportunity announcements (never misclassified as papers)
  if (
    signals.venueCallLabel ||
    signals.explicitContentKind === 'opportunity' ||
    (!isPaperUrlOrPrefix && OPPORTUNITY_TITLE_RE.test(title))
  ) {
    return 'opportunity'
  }

  // 2. Research papers (OpenReview, ArXiv, HF Papers)
  if (isPaperUrlOrPrefix) {
    return 'paper'
  }

  // 3. Explicit connector-tagged contentKind (e.g. GitHub release, curated lab policy, HF blog)
  if (signals.explicitContentKind) {
    return signals.explicitContentKind
  }

  // 4. Open-source releases, repositories, weights, and HF engineering blog
  const hasGithubConnector = items.some((i) => i.connectorType === 'github')
  if (
    hasGithubConnector ||
    (host === 'huggingface.co' && canonicalUrl.includes('/blog/')) ||
    (RELEASE_HOSTS.has(host) && !canonicalUrl.includes('/papers/'))
  ) {
    return 'release'
  }

  // 5. Frontier lab announcements, compute/scaling reports, and AI policy
  if (INDUSTRY_POLICY_HOSTS.has(host)) {
    return 'industry_policy'
  }

  // 6. Research blogs, lab essays, and interviews
  if (ESSAY_BLOG_HOSTS.has(host)) {
    return 'essay'
  }

  // 7. Specialist forums (Alignment Forum / LessWrong) and generalist debates (HN / Lobsters / Reddit)
  const isCommunityConnector = items.some(
    (i) =>
      i.connectorType === 'hackernews' ||
      i.connectorType === 'lobsters' ||
      i.connectorType === 'reddit'
  )
  if (host === 'alignmentforum.org' || host === 'lesswrong.com') {
    return /\b(debate|critique|response to|against|why .* wrong|open thread)\b/i.test(
      title
    )
      ? 'discussion'
      : 'essay'
  }
  if (isCommunityConnector || signals.hnPoints > 0) {
    return 'discussion'
  }

  return 'essay'
}
