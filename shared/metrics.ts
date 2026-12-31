import type {
  ContentKind,
  RankingFeatureKey,
  ReaderLens,
  ResolvedReaderLens,
  SignalKind,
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
    shortLabel: 'Peer Review',
    measures:
      'Peer-reviewed conference or journal acceptance (e.g. ICLR, NeurIPS, ICML, COLT, JMLR Oral/Spotlight/Poster) or OpenReview review status.',
    goodFor: 'AI & ML researchers seeking vetted scientific rigor and novelty.',
    biasWarning:
      'Lags 3–6 months behind preprints due to review cycles and can reflect conference reviewing variance.',
  },
  venue_call: {
    kind: 'venue_call',
    shortLabel: 'Venue Call / Opportunity',
    measures:
      'Official conference/workshop Call for Papers, challenge track, prize, fellowship, or research program announcement from a recognized venue or lab.',
    goodFor:
      'Discovering timely submission deadlines, workshops, fellowships, grants, and research tracks.',
    biasWarning:
      'Deadlines, acceptance bars, and eligibility vary widely — always confirm exact dates and scope on the official site.',
  },
  specialist_endorsement: {
    kind: 'specialist_endorsement',
    shortLabel: 'Specialist & Curator Signal',
    measures:
      'Editorial selection and breakdowns by human AI research curators (DAIR.AI, Turing Post, The AI Timeline, Interconnects, Ahead of AI), domain-expert forum karma (Alignment Forum, LessWrong), or lab research blogs (BAIR, METR, Lil’Log).',
    goodFor:
      'Researchers seeking human-vetted breakthroughs, first-principles explainers, and timely papers before conference cycles finish.',
    biasWarning:
      'Reflects each curator’s or community’s editorial taste and focus areas; can miss quiet niche theory or outsiders.',
  },
  practitioner_adoption: {
    kind: 'practitioner_adoption',
    shortLabel: 'Engineer Adoption',
    measures:
      'Hugging Face paper upvotes and GitHub repository stars from practitioners and open-weights builders.',
    goodFor:
      'AI engineers looking for immediately runnable models, datasets, benchmarks, and agent harnesses.',
    biasWarning:
      'Heavily favors runnable artifacts and demos; weak or blind on pure theory, proofs, negative results, and conceptual papers without weights.',
  },
  generalist_discussion: {
    kind: 'generalist_discussion',
    shortLabel: 'Generalist Discussion',
    measures:
      'Broad tech-community attention and comment volume (Hacker News, Lobsters, Reddit).',
    goodFor:
      'Industry debates, accessible lab announcements, and cross-disciplinary engineering discussions.',
    biasWarning:
      'Biased toward accessible narratives, controversy, and launches; weak on dense formal or specialized research.',
  },
  multi_source: {
    kind: 'multi_source',
    shortLabel: 'Corroborated',
    measures:
      'Independent appearance of the same paper or article across multiple distinct sources.',
    goodFor: 'Confirming a story broke out of a single echo chamber.',
    biasWarning:
      'Correlates with publicity and cross-posting, not necessarily technical depth.',
  },
  unvetted_preprint: {
    kind: 'unvetted_preprint',
    shortLabel: 'Unvetted Preprint',
    measures:
      'Fresh ArXiv upload matched by title/topic with no peer-review acceptance, specialist endorsement, or community vetting yet.',
    goodFor: 'Bleeding-edge tracking when you are willing to evaluate rigor yourself.',
    biasWarning:
      'Unreviewed — quality ranges from breakthrough preprints to incremental or flawed drafts.',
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
        'Deep query-document relevance match against your topic’s expanded focus facets.',
      blindSpot:
        'Measures topical match to your wording — not scientific rigor, novelty, or truth.',
    },
    semanticRelevance: {
      label: 'Bi-Encoder Facet Match',
      measures:
        'Multi-facet embedding similarity (65% best focus facet + 35% parent topic).',
      blindSpot:
        'Captures semantic proximity, not whether the paper or article is actually worth reading.',
    },
    positiveTaste: {
      label: 'Upvoted / Saved Taste',
      measures: 'Similarity to stories you explicitly upvoted or bookmarked.',
      blindSpot:
        'Can narrow into a filter bubble if you only upvote one sub-style.',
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
      label: 'Intent-Aware Freshness',
      measures:
        'Recency decay tuned by intent (~28d half-life / 150d window for research; ~2.8d / 60d for news & engineering).',
      blindSpot:
        'Measures timeliness, never quality — newer does not mean better.',
    },
    corroborationHeat: {
      label: 'Lens-Weighted Signals',
      measures:
        'Relevance-gated composite of Peer Review, Specialist Endorsement, Engineer Adoption (HF/GitHub), and Generalist Discussion (HN), weighted by each topic’s Reader Lens.',
      blindSpot:
        'Every external metric reflects its community’s bias — inspect per-card badges and pick the right Reader Lens per topic.',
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
      'Automatically chooses Researcher lens for research/theory topics and AI Engineer lens for engineering/systems topics.',
    prioritizes: 'Matches the topic’s detected intent.',
    discounts: 'Avoids applying engineer adoption metrics blindly to research topics.',
  },
  researcher: {
    id: 'researcher',
    label: 'Researcher',
    summary:
      'Optimized for scientific depth, peer-reviewed rigor, and conceptual clarity.',
    prioritizes:
      'Peer-reviewed venues (ICLR/NeurIPS/ICML/COLT/JMLR via OpenReview & ArXiv comments), specialist forums (Alignment Forum/LessWrong karma), and lab research blogs.',
    discounts:
      'Hugging Face upvotes & GitHub stars (shown as badges, heavily discounted because they favor runnable artifacts over theory) and generalist hype.',
  },
  engineer: {
    id: 'engineer',
    label: 'AI Engineer',
    summary:
      'Optimized for adoptable models, benchmarks, harnesses, systems engineering, and practitioner discussion.',
    prioritizes:
      'Hugging Face upvotes, GitHub stars, runnable code/weights, and high-signal HN/Lobsters engineering discussions.',
    discounts:
      'Slow conference review cycles when practical open-weights releases move faster.',
  },
  balanced: {
    id: 'balanced',
    label: 'Balanced',
    summary:
      'Blends peer-reviewed scholarship, specialist writing, practitioner traction, and broad discussion evenly.',
    prioritizes: 'Cross-cutting work validated by both researchers and builders.',
    discounts: 'Single-signal spikes without topical facet relevance.',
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
    specialistEndorsement: 0.95,
    generalistDiscussion: 0.4,
    practitionerAdoption: 0.15,
  },
  engineer: {
    peerReview: 0.45,
    specialistEndorsement: 0.55,
    generalistDiscussion: 0.85,
    practitionerAdoption: 1.0,
  },
  balanced: {
    peerReview: 0.75,
    specialistEndorsement: 0.75,
    generalistDiscussion: 0.7,
    practitionerAdoption: 0.65,
  },
}

export const ALL_CONTENT_KINDS: ReadonlyArray<ContentKind> = [
  'paper',
  'opportunity',
  'essay',
  'release',
  'discussion',
  'industry_policy',
]

export interface ContentKindMeta {
  id: ContentKind
  label: string
  shortLabel: string
  description: string
}

export const CONTENT_KIND_META: Record<ContentKind, ContentKindMeta> = {
  paper: {
    id: 'paper',
    label: 'Research Papers',
    shortLabel: 'Paper',
    description: 'Peer-reviewed conference/journal papers and research preprints.',
  },
  opportunity: {
    id: 'opportunity',
    label: 'Opportunities & CFPs',
    shortLabel: 'Opportunity',
    description:
      'Calls for papers, workshops, fellowships, grants, residencies, challenges, and prizes.',
  },
  essay: {
    id: 'essay',
    label: 'Essays & Lab Blogs',
    shortLabel: 'Essay',
    description:
      'Long-form research essays, lab blogs (BAIR, Lil’Log, METR), and researcher interviews.',
  },
  release: {
    id: 'release',
    label: 'Releases & Tools',
    shortLabel: 'Release',
    description:
      'Open-source repositories, weights, datasets, adapters, and benchmark harnesses.',
  },
  discussion: {
    id: 'discussion',
    label: 'Community Debates',
    shortLabel: 'Debate',
    description:
      'Critiques, meta-science debates, and high-signal forum threads (HN, Alignment Forum, LessWrong).',
  },
  industry_policy: {
    id: 'industry_policy',
    label: 'Labs, Compute & Policy',
    shortLabel: 'Policy & Labs',
    description:
      'Frontier lab announcements, compute/scaling analyses (Epoch AI), safety cases, and policy shifts.',
  },
}

const VALID_CONTENT_KIND_SET = new Set<string>(ALL_CONTENT_KINDS)

export function defaultContentMixForLens(
  lens: ResolvedReaderLens
): TopicContentMix {
  if (lens === 'researcher') {
    return {
      primaryKind: 'paper',
      primaryShare: 0.65,
      enabledKinds: [...ALL_CONTENT_KINDS],
    }
  }
  if (lens === 'engineer') {
    return {
      primaryKind: 'release',
      primaryShare: 0.45,
      enabledKinds: [...ALL_CONTENT_KINDS],
    }
  }
  return {
    primaryKind: null,
    primaryShare: 0.5,
    enabledKinds: [...ALL_CONTENT_KINDS],
  }
}

export function normalizeContentMix(
  raw: Partial<TopicContentMix> | null | undefined,
  fallbackLens: ResolvedReaderLens
): TopicContentMix {
  const defaults = defaultContentMixForLens(fallbackLens)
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
    ? Number(Math.max(0.3, Math.min(0.9, shareNum)).toFixed(2))
    : defaults.primaryShare

  return {
    primaryKind,
    primaryShare,
    enabledKinds: finalEnabled,
  }
}
