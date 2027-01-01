import type {
  ContentKind,
  DiversityMode,
  ExplorationMode,
  StoryCluster,
  TopicContentMix,
} from '../../shared/types.ts'
import { cosineSimilarity } from '../embeddings/provider.ts'
import { UNSEEN_ACTIVE_UNCERTAINTY } from './ranker.ts'

export interface DiversifyOptions {
  limit: number
  mode: DiversityMode
  explorationMode?: ExplorationMode
  skipTopicDiversity?: boolean
  skipSourceDiversity?: boolean
  skipConnectorDiversity?: boolean
  skipExploration?: boolean
  /** Per-topic content-mix quotas (primaryKind, primaryShare, enabledKinds) */
  topicContentMixes?: Map<string, TopicContentMix>
  /** Explicit positive-feedback taste centroids for measuring multi-interest semantic novelty */
  positiveCentroids?: Float32Array[]
  /** Single-centroid fallback (backwards compatible) */
  positiveCentroid?: Float32Array | null
  /** Explicit interaction counts (upvotes + saves + downvotes) per sourceId */
  sourceInteractionCounts?: Map<string, number>
  /** Tail clusters from the previous page so infinite scroll continues the diversity rhythm */
  seedWindow?: StoryCluster[]
}

const MODE_PARAMS: Record<
  Exclude<DiversityMode, 'off'>,
  { lambda: number; alpha: number }
> = {
  balanced: { lambda: 0.74, alpha: 1.0 },
  high: { lambda: 0.6, alpha: 1.45 },
}

const EXPLORATION_CADENCE: Record<
  Exclude<ExplorationMode, 'off'>,
  { firstIndex: number; interval: number }
> = {
  low: { firstIndex: 5, interval: 10 }, // #6, #16, #26...
  balanced: { firstIndex: 4, interval: 7 }, // #5, #12, #19...
  high: { firstIndex: 3, interval: 4 }, // #4, #8, #12...
}

const EXPOSURE_DECAY_BASE = 0.5
const SEM_WINDOW = 6
const MIN_SCORE_SPAN = 1e-3
const EXPLORATION_SCORE_PERCENTILE = 0.5
const SECONDARY_QUALITY_PERCENTILE = 0.25
const BASELINE_SAMPLE_LIMIT = 24
const DEFAULT_BASELINE_COS = 0.25
const MIN_COS_HEADROOM = 0.15
const DEFAULT_SEMANTIC_NOVELTY = 0.5
const CONTENT_MIX_MIN_ITEMS = 2

function computePercentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p)))
  return sorted[idx]
}

function computeExponentialExposure(
  history: StoryCluster[],
  matches: (item: StoryCluster) => boolean
): number {
  let exposure = 0
  let decay = EXPOSURE_DECAY_BASE
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (matches(history[i])) exposure += decay
    decay *= EXPOSURE_DECAY_BASE
  }
  return exposure
}

function getPrimarySourceId(c: StoryCluster): string {
  return c.sources[0]?.sourceId ?? ''
}

function getPrimaryConnector(c: StoryCluster): string {
  return c.sources[0]?.connectorType ?? ''
}

function isExplorationSlot(step: number, mode: ExplorationMode): boolean {
  if (mode === 'off') return false
  const { firstIndex, interval } = EXPLORATION_CADENCE[mode]
  return step >= firstIndex && (step - firstIndex) % interval === 0
}

function computeSourceUncertainty(
  c: StoryCluster,
  sourceInteractionCounts?: Map<string, number>
): number {
  const primary = c.sources[0]
  if (!primary) return 0
  const n = Math.max(0, sourceInteractionCounts?.get(primary.sourceId) ?? 0)
  if (primary.sourceStatus === 'trial') {
    return 1 / Math.sqrt(n + 1)
  }
  if (primary.sourceStatus === 'active' && n === 0) {
    return UNSEEN_ACTIVE_UNCERTAINTY
  }
  return 0
}

/**
 * Stage 3 Diversity & Exploration Reranker:
 * - Exploit slots: Greedy Maximal Marginal Relevance (MMR) + parameter-free exponential
 *   recency exposure (2^(-k)) for topic, source, and aggregator channel interleaving.
 * - Exploration slots (Layer B): Every Kth slot (never #1–#3), deterministically
 *   surfaces the highest-utility untested/trial source or above-median novel story
 *   that clears the score-distribution-aware pool median guardrail (>= p50).
 * - Centers pairwise cosine similarity against the pool's baseline so models with tighter
 *   cosine cones (e.g. EmbeddingGemma 2 at 0.60–0.85) don't over-penalize every pair.
 */
export function diversifyClusters(
  candidates: StoryCluster[],
  vectors: Map<string, Float32Array>,
  opts: DiversifyOptions
): StoryCluster[] {
  const limit = Math.max(0, opts.limit)
  if (limit === 0 || candidates.length === 0) return []

  const explorationMode: ExplorationMode = opts.skipExploration
    ? 'off'
    : (opts.explorationMode ?? 'low')
  const useMmr = opts.mode !== 'off'

  const hasCustomContentMix = Boolean(
    opts.topicContentMixes &&
      Array.from(opts.topicContentMixes.values()).some(
        (m) => Boolean(m.primaryKind) && m.enabledKinds.length > 1
      )
  )

  if (
    (!useMmr && explorationMode === 'off' && !hasCustomContentMix) ||
    candidates.length <= 1
  ) {
    return candidates.slice(0, limit)
  }

  const mmrParams = useMmr ? MODE_PARAMS[opts.mode as Exclude<DiversityMode, 'off'>] : null
  const n = candidates.length
  const targetCount = Math.min(limit, n)

  // 1. Min-max normalize relevance scores into [0, 1] and compute ungated pool quartiles
  let minScore = Infinity
  let maxScore = -Infinity
  const ungatedScores: number[] = []
  for (const c of candidates) {
    if (c.finalScore < minScore) minScore = c.finalScore
    if (c.finalScore > maxScore) maxScore = c.finalScore
    if (!c.isGated) ungatedScores.push(c.finalScore)
  }
  const scoreSpan = Math.max(MIN_SCORE_SPAN, maxScore - minScore)
  const normRel = candidates.map((c) => (c.finalScore - minScore) / scoreSpan)
  const explorationFloor = computePercentile(
    ungatedScores,
    EXPLORATION_SCORE_PERCENTILE
  )

  // 2. Estimate pool baseline pairwise cosine over the top sample so MMR works identically across
  //    all-MiniLM (baseline ~0.2) and EmbeddingGemma 2 (baseline ~0.6)
  let baseCosSum = 0
  let baseCosCount = 0
  const sampleLimit = Math.min(n, BASELINE_SAMPLE_LIMIT)
  for (let i = 0; i < sampleLimit; i += 1) {
    const vi = vectors.get(candidates[i].id)
    if (!vi) continue
    for (let j = i + 1; j < sampleLimit; j += 1) {
      const vj = vectors.get(candidates[j].id)
      if (!vj) continue
      baseCosSum += Math.max(0, cosineSimilarity(vi, vj))
      baseCosCount += 1
    }
  }
  const baselineCos =
    baseCosCount > 0 ? baseCosSum / baseCosCount : DEFAULT_BASELINE_COS
  const cosHeadroom = Math.max(MIN_COS_HEADROOM, 1 - baselineCos)

  // 3. Greedy selection with semantic MMR, exponential exposure decay, exploration & content-mix quotas
  const selected: StoryCluster[] = []
  const history: StoryCluster[] = (opts.seedWindow ?? []).slice(-SEM_WINDOW)
  const used = new Uint8Array(n)
  const topicContentMixes = opts.topicContentMixes

  // Track per-topic content-kind distribution (seeded from previous page if paginating)
  const topicTotalCounts = new Map<string, number>()
  const topicKindCounts = new Map<string, Map<ContentKind, number>>()
  const recordSelectedMix = (c: StoryCluster) => {
    if (!c.primaryTopicId || !c.contentKind) return
    topicTotalCounts.set(
      c.primaryTopicId,
      (topicTotalCounts.get(c.primaryTopicId) ?? 0) + 1
    )
    const kindMap =
      topicKindCounts.get(c.primaryTopicId) ?? new Map<ContentKind, number>()
    kindMap.set(c.contentKind, (kindMap.get(c.contentKind) ?? 0) + 1)
    topicKindCounts.set(c.primaryTopicId, kindMap)
  }
  for (const h of opts.seedWindow ?? []) {
    recordSelectedMix(h)
  }
  const secondaryQualityFloor = computePercentile(
    ungatedScores,
    SECONDARY_QUALITY_PERCENTILE
  )

  const computeCenteredRedundancy = (
    c: StoryCluster,
    recentSem: StoryCluster[]
  ): number => {
    const cv = vectors.get(c.id)
    if (!cv || recentSem.length === 0) return 0
    let maxSim = 0
    for (const s of recentSem) {
      const sv = vectors.get(s.id)
      if (!sv) continue
      const sim = cosineSimilarity(cv, sv)
      if (sim > maxSim) maxSim = sim
    }
    return Math.max(0, Math.min(1, (maxSim - baselineCos) / cosHeadroom))
  }

  for (let step = 0; step < targetCount; step += 1) {
    const recentSem = history.slice(-SEM_WINDOW)

    // Layer B: Controlled Exploration Slot (never slots #1–#3)
    if (isExplorationSlot(step, explorationMode)) {
      const activeCentroids =
        opts.positiveCentroids && opts.positiveCentroids.length > 0
          ? opts.positiveCentroids
          : opts.positiveCentroid
            ? [opts.positiveCentroid]
            : []

      const eligible: Array<{
        idx: number
        sourceUncertainty: number
        semanticNovelty: number
        hasVector: boolean
      }> = []
      const noveltySamples: number[] = []

      for (let i = 0; i < n; i += 1) {
        if (used[i]) continue
        const c = candidates[i]

        // Score-distribution-aware relevance guardrail: must sit at or above ungated pool median
        if (c.isGated || c.finalScore < explorationFloor) continue

        // Source freshness: don't repeat a source seen in the recent semantic window
        const srcId = getPrimarySourceId(c)
        if (
          srcId &&
          recentSem.some((h) => getPrimarySourceId(h) === srcId)
        ) {
          continue
        }

        const sourceUncertainty = computeSourceUncertainty(
          c,
          opts.sourceInteractionCounts
        )

        const cv = vectors.get(c.id)
        let semanticNovelty = DEFAULT_SEMANTIC_NOVELTY
        if (cv) {
          const recentRedundancy = computeCenteredRedundancy(c, recentSem)
          semanticNovelty = 1 - recentRedundancy
          if (activeCentroids.length > 0) {
            let maxPosSim = 0
            for (const centroid of activeCentroids) {
              const sim = cosineSimilarity(cv, centroid)
              if (sim > maxPosSim) maxPosSim = sim
            }
            const centeredPosSim = Math.max(
              0,
              Math.min(1, (maxPosSim - baselineCos) / cosHeadroom)
            )
            const centroidNovelty = 1 - centeredPosSim
            semanticNovelty = (semanticNovelty + centroidNovelty) / 2
          }
          noveltySamples.push(semanticNovelty)
        }

        eligible.push({
          idx: i,
          sourceUncertainty,
          semanticNovelty,
          hasVector: Boolean(cv),
        })
      }

      // Pool-novelty-aware trigger: qualify if untested/trial source OR above-median semantic novelty
      const medianNovelty = computePercentile(
        noveltySamples,
        EXPLORATION_SCORE_PERCENTILE
      )
      let bestExploreIdx = -1
      let bestExploreUtil = -Infinity

      for (const item of eligible) {
        const isNovel = item.hasVector && item.semanticNovelty > medianNovelty
        if (item.sourceUncertainty <= 0 && !isNovel) continue

        // Unweighted mean over three [0, 1]-normalized signals
        const exploreUtil =
          (normRel[item.idx] + item.sourceUncertainty + item.semanticNovelty) / 3

        if (exploreUtil > bestExploreUtil) {
          bestExploreUtil = exploreUtil
          bestExploreIdx = item.idx
        }
      }

      if (bestExploreIdx !== -1) {
        used[bestExploreIdx] = 1
        const chosen: StoryCluster = {
          ...candidates[bestExploreIdx],
          isExplorationPick: true,
        }
        selected.push(chosen)
        history.push(chosen)
        recordSelectedMix(chosen)
        continue
      }
    }

    // Content-Mix Quota Check (never overrides slot #1):
    // When viewing a single topic (or a single-topic pool) that defines a primaryKind and secondary enabledKinds,
    // reserve remaining slots round-robin across enabled secondary kinds that pass the p25 floor,
    // while keeping multi-topic streams free to interleave across all enabled topics.
    let preferredQuotaIndices: Set<number> | null = null
    const distinctTopicsCount = new Set(
      candidates.map((c) => c.primaryTopicId).filter(Boolean)
    ).size
    const allowHardContentMixLock =
      Boolean(opts.skipTopicDiversity) || distinctTopicsCount <= 1
    if (
      allowHardContentMixLock &&
      step >= 1 &&
      topicContentMixes &&
      topicContentMixes.size > 0
    ) {
      let leadTopicId: string | null = null
      for (let i = 0; i < n; i += 1) {
        if (!used[i] && candidates[i].primaryTopicId) {
          leadTopicId = candidates[i].primaryTopicId
          break
        }
      }
      const mix = leadTopicId ? topicContentMixes.get(leadTopicId) : undefined
      if (
        leadTopicId &&
        mix &&
        mix.primaryKind &&
        mix.enabledKinds.length > 1
      ) {
        const totalForTopic = topicTotalCounts.get(leadTopicId) ?? 0
        const kindMap = topicKindCounts.get(leadTopicId)
        const primaryCount = kindMap?.get(mix.primaryKind) ?? 0
        const primaryRatio =
          totalForTopic > 0 ? primaryCount / totalForTopic : 0

        if (
          totalForTopic >= CONTENT_MIX_MIN_ITEMS &&
          primaryRatio >= mix.primaryShare
        ) {
          const secondaryBuckets = new Map<ContentKind, number[]>()
          for (let i = 0; i < n; i += 1) {
            if (used[i]) continue
            const c = candidates[i]
            if (
              c.primaryTopicId !== leadTopicId ||
              c.isGated ||
              !c.contentKind ||
              c.contentKind === mix.primaryKind ||
              !mix.enabledKinds.includes(c.contentKind) ||
              c.finalScore < secondaryQualityFloor
            ) {
              continue
            }
            const arr = secondaryBuckets.get(c.contentKind) ?? []
            arr.push(i)
            secondaryBuckets.set(c.contentKind, arr)
          }
          if (secondaryBuckets.size > 0) {
            let minKindCount = Infinity
            for (const kind of secondaryBuckets.keys()) {
              const cnt = kindMap?.get(kind) ?? 0
              if (cnt < minKindCount) minKindCount = cnt
            }
            const chosenPool = new Set<number>()
            for (const [kind, indices] of secondaryBuckets.entries()) {
              if ((kindMap?.get(kind) ?? 0) === minKindCount) {
                for (const idx of indices) chosenPool.add(idx)
              }
            }
            if (chosenPool.size > 0) {
              preferredQuotaIndices = chosenPool
            }
          }
        } else if (
          totalForTopic >= CONTENT_MIX_MIN_ITEMS &&
          primaryRatio < mix.primaryShare
        ) {
          const primaryPool = new Set<number>()
          for (let i = 0; i < n; i += 1) {
            if (used[i]) continue
            const c = candidates[i]
            if (
              c.primaryTopicId === leadTopicId &&
              c.contentKind === mix.primaryKind &&
              !c.isGated
            ) {
              primaryPool.add(i)
            }
          }
          if (primaryPool.size > 0) {
            preferredQuotaIndices = primaryPool
          }
        }
      }
    }

    // Standard Exploit + MMR Diversity step (scoped to preferredQuotaIndices when a quota slot is active)
    let bestIdx = -1
    let bestObj = -Infinity

    for (let i = 0; i < n; i += 1) {
      if (used[i]) continue
      if (preferredQuotaIndices && !preferredQuotaIndices.has(i)) continue
      const c = candidates[i]

      if (!mmrParams) {
        if (c.finalScore > bestObj) {
          bestObj = c.finalScore
          bestIdx = i
        }
        continue
      }

      const { lambda, alpha } = mmrParams

      // Axis 1: Centered Semantic Redundancy (MMR)
      const maxCenteredRedundancy = computeCenteredRedundancy(c, recentSem)

      // Axis 2: Parameter-free Exponential Recency Exposure for Topic Interleaving
      const topicExposure =
        !opts.skipTopicDiversity && c.primaryTopicId
          ? computeExponentialExposure(
              history,
              (h) => h.primaryTopicId === c.primaryTopicId
            )
          : 0

      // Axis 3: Parameter-free Exponential Recency Exposure for Source & Aggregator Channel Fatigue
      let sourceExposure = 0
      if (!opts.skipSourceDiversity) {
        const srcId = getPrimarySourceId(c)
        if (srcId) {
          sourceExposure += computeExponentialExposure(
            history,
            (h) => getPrimarySourceId(h) === srcId
          )
        }
        if (!opts.skipConnectorDiversity) {
          const conn = getPrimaryConnector(c)
          // Independent RSS publications already have distinct sourceIds; apply channel exposure
          // to shared aggregator channels (HN, Reddit, Lobsters, Bluesky, GitHub, ArXiv)
          if (conn && conn !== 'rss') {
            sourceExposure += computeExponentialExposure(
              history,
              (h) => getPrimaryConnector(h) === conn
            )
          }
        }
      }

      const obj =
        lambda * normRel[i] -
        (1 - lambda) * maxCenteredRedundancy -
        alpha * (topicExposure + sourceExposure)

      if (obj > bestObj) {
        bestObj = obj
        bestIdx = i
      }
    }

    if (bestIdx === -1) break
    used[bestIdx] = 1
    const chosen = candidates[bestIdx]
    selected.push(chosen)
    history.push(chosen)
    recordSelectedMix(chosen)
  }

  return selected
}
