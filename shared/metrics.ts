import { API_KEY_MIN_LENGTH, CONTENT_MIX_PRIMARY_SHARE } from './constants.ts'
import type {
  ContentKind,
  LlmConfig,
  RankingFeatureKey,
  ReaderLens,
  ResolvedReaderLens,
  SignalKind,
  SourceEpistemicRole,
  TopicContentMix,
} from './types.ts'

export interface SignalDefinition {
  kind: SignalKind
  shortLabel: string
  measures: string
  goodFor: string
  biasWarning: string
}

export const SIGNAL_DEFINITIONS: Record<SignalKind, SignalDefinition> = {
  peer_review: {
    kind: 'peer_review',
    shortLabel: 'Peer-Reviewed Venue',
    measures:
      'Published or accepted journal/conference venue noted in the paper metadata across CS, physics, biology, economics, or math.',
    goodFor: 'Readers looking for formally peer-reviewed work rather than unreviewed drafts.',
    biasWarning:
      'Lags months behind preprints due to review cycles and reflects venue reviewing variance.',
  },
  venue_call: {
    kind: 'venue_call',
    shortLabel: 'Call / Event',
    measures:
      'Open call for proposals/papers, conference track, fellowship, grant, or challenge announcement.',
    goodFor: 'Discovering timely deadlines, grants, fellowships, and open calls.',
    biasWarning:
      'Deadlines and eligibility change — always verify details on the official announcement.',
  },
  specialist_endorsement: {
    kind: 'specialist_endorsement',
    shortLabel: 'Direct / Social Signal',
    measures:
      'Direct engagement on independent publications or open social feeds (such as Bluesky shares and specialist forums).',
    goodFor: 'Catching timely ideas and commentary directly from practitioners and authors.',
    biasWarning:
      'Reflects author reach and specific online circles; can miss quieter voices outside those networks.',
  },
  practitioner_adoption: {
    kind: 'practitioner_adoption',
    shortLabel: 'Builder Adoption',
    measures:
      'Open-source repository stars, releases, and practitioner adoption signals (such as GitHub traction).',
    goodFor: 'Builders looking for immediately runnable libraries, tools, and releases.',
    biasWarning:
      'Heavily favors runnable code and launches; blind to pure analysis, theory, and essays without a repo.',
  },
  generalist_discussion: {
    kind: 'generalist_discussion',
    shortLabel: 'Community Discussion',
    measures:
      'Time-decayed velocity and comment activity across broad communities (Hacker News, Lobsters, Reddit).',
    goodFor: 'Debates, practical postmortems, cross-disciplinary commentary, and breaking announcements.',
    biasWarning:
      'Biased toward accessible narratives, controversy, and launches; weaker on dense niche material.',
  },
  multi_source: {
    kind: 'multi_source',
    shortLabel: 'Corroborated',
    measures:
      'Independent appearance of the same link or story across multiple distinct sources.',
    goodFor: 'Confirming a story broke out of a single feed or community.',
    biasWarning:
      'Correlates with publicity and cross-posting, not necessarily intellectual depth.',
  },
  unvetted_preprint: {
    kind: 'unvetted_preprint',
    shortLabel: 'Unreviewed Preprint',
    measures:
      'Fresh scientific preprint with no venue acceptance or community corroboration yet.',
    goodFor: 'Early tracking when you want to evaluate quality yourself.',
    biasWarning:
      'Unreviewed — quality ranges from major breakthroughs to rough or flawed drafts.',
  },
}

export interface RankingFeatureMeta {
  label: string
  measures: string
  blindSpot: string
}

export const RANKING_FEATURE_META: Record<RankingFeatureKey, RankingFeatureMeta> =
  {
    crossEncoderProb: {
      label: 'Cross-Encoder Precision',
      measures:
        'Deep query-document relevance match against your topic’s focus facets.',
      blindSpot:
        'Measures topical match to your wording — not rigor, truth, or depth.',
    },
    semanticRelevance: {
      label: 'Bi-Encoder Facet Match',
      measures:
        'Multi-facet local embedding similarity against your topic and keywords.',
      blindSpot:
        'Captures semantic proximity, not whether an article is well-argued or novel.',
    },
    positiveTaste: {
      label: 'Upvoted / Saved Taste',
      measures: 'Similarity to stories you explicitly upvoted or bookmarked.',
      blindSpot:
        'Can narrow into a filter bubble if you only upvote one narrow style.',
    },
    negativeTaste: {
      label: 'Downvoted Avoidance',
      measures: 'Distance from stories you explicitly downvoted.',
      blindSpot: 'Applies broadly to similar phrasing as well as substance.',
    },
    antiInterest: {
      label: 'Anti-Interest Penalty',
      measures: 'Similarity to your explicit anti-interests and muted phrases.',
      blindSpot: 'Literal phrase mutes can occasionally catch meta-discussions.',
    },
    sourceTrust: {
      label: 'Source Track Record',
      measures:
        'Your historical upvote/save ratio on this source plus pinned status.',
      blindSpot:
        'Established sources start with an advantage over newly discovered ones.',
    },
    freshness: {
      label: 'Continuous Freshness',
      measures:
        'Time-decay curve keeping your continuous stream alive with breaking and recent items.',
      blindSpot:
        'Measures timeliness, never quality — newer does not automatically mean better.',
    },
    corroborationHeat: {
      label: 'Momentum & Signals',
      measures:
        'Relevance-gated, time-decayed velocity across community discussions, open-source traction, social shares, and multi-source corroboration, weighted by each topic’s lens.',
      blindSpot:
        'Every external metric reflects its community’s selection bias — inspect per-card provenance badges.',
    },
    novelty: {
      label: 'Novelty & Distinctness',
      measures:
        'Local embedding information gain — demotes near-duplicate derivative rehashes of recent stories while lifting distinct angles.',
      blindSpot:
        'Being unusual or distinct does not guarantee factual accuracy or lasting value.',
    },
  }

export interface ReaderLensMeta {
  id: ReaderLens
  label: string
  summary: string
  prioritizes: string
  discounts: string
}

export const READER_LENS_META: Record<ReaderLens, ReaderLensMeta> = {
  auto: {
    id: 'auto',
    label: 'Auto',
    summary:
      'Automatically balances signal weights from the topic’s phrasing (primary depth vs. builder traction vs. balanced).',
    prioritizes: 'Matches the topic’s natural intent.',
    discounts: 'Avoids applying launch/star metrics blindly to analytical or research topics.',
  },
  balanced: {
    id: 'balanced',
    label: 'Balanced',
    summary:
      'Blends independent blogs, primary sources, community discussion, and open-source releases evenly.',
    prioritizes: 'Cross-cutting stories validated across independent sources.',
    discounts: 'Single-channel spikes without genuine topic relevance.',
  },
  researcher: {
    id: 'researcher',
    label: 'Deep / Primary',
    summary:
      'Optimized for primary sources, long-form analysis, and peer-reviewed technical or scientific depth.',
    prioritizes:
      'Primary publications, peer-reviewed venues, independent deep dives, and high-signal specialist threads.',
    discounts:
      'Repo star-chasing, product launches, and transient viral hype.',
  },
  engineer: {
    id: 'engineer',
    label: 'Builder / Practical',
    summary:
      'Optimized for shippable tools, open-source releases, engineering postmortems, and practitioner discussions.',
    prioritizes:
      'Open-source releases, GitHub traction, practical tutorials, and active HN/Lobsters builder threads.',
    discounts:
      'Slow formal publication cycles when hands-on tools and code move faster.',
  },
}

export interface LensSignalWeights {
  peerReview: number
  specialistEndorsement: number
  practitionerAdoption: number
  generalistDiscussion: number
}

export const LENS_SIGNAL_WEIGHTS: Record<
  ResolvedReaderLens,
  LensSignalWeights
> = {
  researcher: {
    peerReview: 1.0,
    specialistEndorsement: 0.9,
    generalistDiscussion: 0.5,
    practitionerAdoption: 0.2,
  },
  engineer: {
    peerReview: 0.45,
    specialistEndorsement: 0.6,
    generalistDiscussion: 0.85,
    practitionerAdoption: 1.0,
  },
  balanced: {
    peerReview: 0.75,
    specialistEndorsement: 0.75,
    generalistDiscussion: 0.75,
    practitionerAdoption: 0.7,
  },
}

export const ALL_CONTENT_KINDS: ReadonlyArray<ContentKind> = [
  'essay',
  'discussion',
  'release',
  'paper',
  'industry_policy',
  'opportunity',
]

export interface ContentKindMeta {
  id: ContentKind
  label: string
  shortLabel: string
  description: string
}

export const CONTENT_KIND_META: Record<ContentKind, ContentKindMeta> = {
  essay: {
    id: 'essay',
    label: 'Articles & Essays',
    shortLabel: 'Article',
    description:
      'Independent blogs, deep-dive analyses, tutorials, postmortems, and commentary.',
  },
  discussion: {
    id: 'discussion',
    label: 'Discussions',
    shortLabel: 'Discussion',
    description:
      'Community threads, critiques, and active debates across HN, Lobsters, Reddit, and Bluesky.',
  },
  release: {
    id: 'release',
    label: 'Releases & Tools',
    shortLabel: 'Release',
    description:
      'Open-source software, packages, libraries, benchmarks, and developer tools.',
  },
  paper: {
    id: 'paper',
    label: 'Papers & Preprints',
    shortLabel: 'Paper',
    description:
      'Scientific and technical papers or preprints across any discipline.',
  },
  industry_policy: {
    id: 'industry_policy',
    label: 'News & Policy',
    shortLabel: 'News & Policy',
    description:
      'Official announcements, regulation, economics, and industry or market shifts.',
  },
  opportunity: {
    id: 'opportunity',
    label: 'Calls & Events',
    shortLabel: 'Call / Event',
    description:
      'Conferences, workshops, grants, fellowships, open calls, and competitions.',
  },
}

const VALID_CONTENT_KIND_SET = new Set<string>(ALL_CONTENT_KINDS)

function defaultContentMix(): TopicContentMix {
  // Domain-agnostic default: let relevance, novelty, and personal taste rank naturally
  // across all content types without forcing any hardcoded paper/release quota.
  return {
    primaryKind: null,
    primaryShare: CONTENT_MIX_PRIMARY_SHARE.default,
    enabledKinds: [...ALL_CONTENT_KINDS],
  }
}

export function normalizeContentMix(
  raw: Partial<TopicContentMix> | null | undefined,
  _fallbackLens?: ResolvedReaderLens
): TopicContentMix {
  const defaults = defaultContentMix()
  if (!raw || typeof raw !== 'object') return defaults

  const enabled = Array.isArray(raw.enabledKinds)
    ? Array.from(
        new Set(
          raw.enabledKinds.filter((k): k is ContentKind =>
            VALID_CONTENT_KIND_SET.has(String(k))
          )
        )
      )
    : defaults.enabledKinds

  const finalEnabled = enabled.length > 0 ? enabled : defaults.enabledKinds

  let primaryKind: ContentKind | null = defaults.primaryKind
  if (raw.primaryKind === null) {
    primaryKind = null
  } else if (
    typeof raw.primaryKind === 'string' &&
    VALID_CONTENT_KIND_SET.has(raw.primaryKind)
  ) {
    primaryKind = raw.primaryKind as ContentKind
  }
  if (primaryKind && !finalEnabled.includes(primaryKind)) {
    primaryKind = finalEnabled[0] ?? null
  }

  const shareNum = Number(raw.primaryShare)
  const primaryShare = Number.isFinite(shareNum)
    ? Number(
        Math.max(
          CONTENT_MIX_PRIMARY_SHARE.min,
          Math.min(CONTENT_MIX_PRIMARY_SHARE.max, shareNum)
        ).toFixed(2)
      )
    : defaults.primaryShare

  return {
    primaryKind,
    primaryShare,
    enabledKinds: finalEnabled,
  }
}

export const EPISTEMIC_ROLE_META: Record<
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
    label: 'Artifact Stream',
    color: '#0891b2',
  },
}

export function isLlmConfigured(cfg: LlmConfig | null | undefined): boolean {
  if (!cfg || cfg.provider === 'none') return false
  if (cfg.provider === 'ollama') return true
  return Boolean(cfg.apiKey && cfg.apiKey.trim().length >= API_KEY_MIN_LENGTH)
}
