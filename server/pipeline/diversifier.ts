import type {
  ContentKind,
  DiversityMode,
  ExplorationMode,
  StoryCluster,
  TopicContentMix,
} from '../../shared/types.ts'
import { cosineSimilarity } from '../embeddings/provider.ts'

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

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2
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
    return 0.2
  }
  return 0
}

/**
 * Stage 3 Diversity & Exploration Reranker:
 * - Exploit slots: Greedy Maximal Marginal Relevance (MMR) + Soft Sliding-Window
 *   Topic & Source Interleaving.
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

  if ((!useMmr && explorationMode === 'off') || candidates.length <= 1) {
    return candidates.slice(0, limit)
  }

  const mmrParams = useMmr ? MODE_PARAMS[opts.mode as Exclude<DiversityMode, 'off'>] : null
  const n = candidates.length
  const targetCount = Math.min(limit, n)

  // 1. Min-max normalize relevance scores into [0, 1] and compute ungated pool median (p50)
  let minScore = Infinity
  let maxScore = -Infinity
  const ungatedScores: number[] = []
  for (const c of candidates) {
    if (c.finalScore < minScore) minScore = c.finalScore
    if (c.finalScore > maxScore) maxScore = c.finalScore
    if (!c.isGated) ungatedScores.push(c.finalScore)
  }
  const scoreSpan = Math.max(1e-3, maxScore - minScore)
  const normRel = candidates.map((c) => (c.finalScore - minScore) / scoreSpan)
  const explorationFloor = computeMedian(ungatedScores)

  // 2. Estimate pool baseline pairwise cosine (fast sample of up to 40 pairs) so MMR
  //    works identically across all-MiniLM (baseline ~0.2) and EmbeddingGemma 2 (baseline ~0.6)
  let baseCosSum = 0
  let baseCosCount = 0
  const sampleLimit = Math.min(n, 24)
  for (let i = 0; i < sampleLimit; i += 2) {
    const vi = vectors.get(candidates[i].id)
    if (!vi) continue
    for (let j = i + 1; j < sampleLimit; j += 3) {
      const vj = vectors.get(candidates[j].id)
      if (!vj) continue
      baseCosSum += Math.max(0, cosineSimilarity(vi, vj))
      baseCosCount += 1
    }
  }
  const baselineCos = baseCosCount > 0 ? baseCosSum / baseCosCount : 0.25
  const cosHeadroom = Math.max(0.15, 1 - baselineCos)

  // 3. Greedy selection with sliding semantic, topic, source windows + controlled exploration + content-mix quotas
  const selected: StoryCluster[] = []
  const history: StoryCluster[] = (opts.seedWindow ?? []).slice(-6)
  const used = new Uint8Array(n)
  const SEM_WINDOW = 6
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
  const secondaryQualityFloor = Math.max(35, explorationFloor * 0.78)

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
    const recentTopic4 = history.slice(-4)
    const recentSource5 = history.slice(-5)
    const recentSource2 = history.slice(-2)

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

        // Source freshness: don't repeat a source seen in the last 5 slots
        const srcId = getPrimarySourceId(c)
        if (
          srcId &&
          recentSource5.some((h) => getPrimarySourceId(h) === srcId)
        ) {
          continue
        }

        const sourceUncertainty = computeSourceUncertainty(
          c,
          opts.sourceInteractionCounts
        )

        const cv = vectors.get(c.id)
        let semanticNovelty = 0.5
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
      const medianNovelty = computeMedian(noveltySamples)
      let bestExploreIdx = -1
      let bestExploreUtil = -Infinity

      for (const item of eligible) {
        const isNovel = item.hasVector && item.semanticNovelty > medianNovelty
        if (item.sourceUncertainty <= 0 && !isNovel) continue

        const exploreUtil =
          0.45 * normRel[item.idx] +
          0.35 * item.sourceUncertainty +
          0.2 * item.semanticNovelty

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
    // When a topic defines a primaryKind (e.g. 'paper' at 65%) and secondary enabledKinds,
    // reserve ~35% of slots round-robin across enabled secondary kinds that pass the quality floor,
    // and ensure primary papers never drop below their target majority share.
    let preferredQuotaIndices: Set<number> | null = null
    if (
      step >= 1 &&
      topicContentMixes &&
      topicContentMixes.size > 0
    ) {
      // Find the highest-scoring remaining candidate's topic to check its quota balance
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

        if (totalForTopic >= 2 && primaryRatio >= mix.primaryShare) {
          // Reserve this slot for an under-represented enabled secondary kind passing quality floor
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
            // Pick the least-represented available secondary kind(s) so all enabled types surface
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
          totalForTopic >= 2 &&
          primaryRatio < mix.primaryShare - 0.12
        ) {
          // Primary share fell below target — prefer primaryKind candidates so secondary items never crowd out papers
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

    // Compute tail streaks once per step
    const tail = history[history.length - 1]
    const prevTail = history[history.length - 2]
    const tailTopic = tail?.primaryTopicId ?? null
    const topicStreak2 =
      Boolean(tailTopic) && prevTail?.primaryTopicId === tailTopic
    const tailConnector = tail ? getPrimaryConnector(tail) : ''
    const connectorStreak2 =
      Boolean(tailConnector) &&
      prevTail !== undefined &&
      getPrimaryConnector(prevTail) === tailConnector

    for (let i = 0; i < n; i += 1) {
      if (used[i]) continue
      if (preferredQuotaIndices && !preferredQuotaIndices.has(i)) continue
      const c = candidates[i]

      if (!mmrParams) {
        // Diversity off, exploration on: pick highest remaining finalScore
        if (c.finalScore > bestObj) {
          bestObj = c.finalScore
          bestIdx = i
        }
        continue
      }

      const { lambda, alpha } = mmrParams

      // Axis 1: Centered Semantic Redundancy (MMR) over last 6 selected items
      const maxCenteredRedundancy = computeCenteredRedundancy(c, recentSem)

      // Axis 2: Soft Topic Interleaving
      let topicPenalty = 0
      if (!opts.skipTopicDiversity && c.primaryTopicId) {
        let recentTopicHits = 0
        for (const h of recentTopic4) {
          if (h.primaryTopicId === c.primaryTopicId) recentTopicHits += 1
        }
        topicPenalty += recentTopicHits * 0.07
        if (topicStreak2 && c.primaryTopicId === tailTopic) {
          topicPenalty += 0.24
        }
      }

      // Axis 3: Source & Connector Channel Fatigue
      let sourcePenalty = 0
      if (!opts.skipSourceDiversity) {
        const srcId = getPrimarySourceId(c)
        if (srcId) {
          let hits5 = 0
          for (const h of recentSource5) {
            if (getPrimarySourceId(h) === srcId) hits5 += 1
          }
          let hits2 = 0
          for (const h of recentSource2) {
            if (getPrimarySourceId(h) === srcId) hits2 += 1
          }
          if (hits2 > 0) sourcePenalty += 0.18
          if (hits5 > hits2) sourcePenalty += (hits5 - hits2) * 0.07
        }

        if (!opts.skipConnectorDiversity) {
          const conn = getPrimaryConnector(c)
          if (conn) {
            let connHits5 = 0
            for (const h of recentSource5) {
              if (getPrimaryConnector(h) === conn) connHits5 += 1
            }
            if (conn === 'rss') {
              // Independent blogs already carry distinct sourceIds; apply only a light RSS streak guard
              if (connHits5 >= 3) sourcePenalty += (connHits5 - 2) * 0.05
              if (connectorStreak2 && conn === tailConnector) {
                sourcePenalty += 0.08
              }
            } else {
              // Aggregator channels (HN, Reddit, Lobsters, Bluesky, GitHub, ArXiv) often span many
              // synthetic query sourceIds; cap monoculture streaks across the 5-item sliding window
              if (connHits5 >= 2) sourcePenalty += (connHits5 - 1) * 0.11
              if (connectorStreak2 && conn === tailConnector) {
                sourcePenalty += 0.22
              }
            }
          }
        }
      }

      const obj =
        lambda * normRel[i] -
        (1 - lambda) * maxCenteredRedundancy -
        alpha * (topicPenalty + sourcePenalty)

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
