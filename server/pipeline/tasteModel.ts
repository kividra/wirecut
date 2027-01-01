import { MS_PER_DAY } from '../../shared/constants.ts'
import { cosineSimilarity, l2Normalize } from '../embeddings/provider.ts'

export interface WeightedVectorSample {
  vector: Float32Array
  weight: number
}

export interface WeightedCentroid {
  vector: Float32Array
  /** Peak recency weight of samples in this cluster (in [floor, 1.0]) */
  freshness: number
}

export interface TasteFeedbackSample {
  topicId: string | null
  vector: Float32Array
  timestampIso: string | null
  polarity: 1 | -1
}

export interface MultiInterestTasteProfile {
  positiveCentroids: Float32Array[]
  negativeCentroids: Float32Array[]
  positiveWeighted: WeightedCentroid[]
  negativeWeighted: WeightedCentroid[]
  clusterCount: number
}

const DEFAULT_HALF_LIFE_DAYS = 14
const DEFAULT_RECENCY_FLOOR = 0.15
const UNKNOWN_TIMESTAMP_WEIGHT = 0.5
const RELATIVE_DISPERSION_THRESHOLD = 0.65 // Accept K -> K+1 only if dispersion drops >= 35%
const DEFAULT_MAX_CLUSTERS = 3
const MIN_SAMPLES_FOR_SPLIT = 4
const MIN_DISPERSION_EPS = 1e-6
const KMEANS_EM_ITERATIONS = 4
const MIN_CLUSTER_SIZE = 2
const MAX_POSITIVE_CLUSTERS_PER_TOPIC = 3
const MAX_NEGATIVE_CLUSTERS_PER_TOPIC = 2

/**
 * Unified exponential recency decay for explicit feedback:
 *   w(t) = floor + (1 - floor) * 2^(-ageDays / halfLifeDays)
 */
export function computeRecencyWeight(
  timestampIso: string | null | undefined,
  nowMs: number,
  halfLifeDays = DEFAULT_HALF_LIFE_DAYS,
  floor = DEFAULT_RECENCY_FLOOR
): number {
  if (!timestampIso) return UNKNOWN_TIMESTAMP_WEIGHT
  const parsed = new Date(timestampIso).getTime()
  if (Number.isNaN(parsed)) return UNKNOWN_TIMESTAMP_WEIGHT
  const ageDays = Math.max(0, (nowMs - parsed) / MS_PER_DAY)
  const decay = Math.pow(2, -ageDays / Math.max(1, halfLifeDays))
  return floor + (1 - floor) * decay
}

/**
 * Computes the L2-normalized weighted average vector over a non-empty set of samples.
 */
function computeWeightedCentroid(
  samples: WeightedVectorSample[]
): Float32Array | null {
  if (samples.length === 0) return null
  const dims = samples[0].vector.length
  if (dims === 0) return null

  const acc = new Float32Array(dims)
  let totalW = 0
  for (const s of samples) {
    if (s.vector.length !== dims) continue
    const w = Math.max(0, s.weight)
    if (w <= 0) continue
    for (let i = 0; i < dims; i += 1) {
      acc[i] += s.vector[i] * w
    }
    totalW += w
  }
  if (totalW <= 0) return null
  return l2Normalize(acc)
}

function maxSampleWeight(samples: WeightedVectorSample[]): number {
  let best = DEFAULT_RECENCY_FLOOR
  for (const s of samples) {
    if (s.weight > best) best = s.weight
  }
  return Math.min(1, best)
}

function sphericalDispersion(
  samples: WeightedVectorSample[],
  centroids: Float32Array[]
): { dispersion: number; assignments: number[] } {
  let dispersion = 0
  const assignments = Array.from({ length: samples.length }, () => 0)

  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i]
    let bestC = 0
    let bestSim = -Infinity
    for (let c = 0; c < centroids.length; c += 1) {
      const sim = cosineSimilarity(s.vector, centroids[c])
      if (sim > bestSim) {
        bestSim = sim
        bestC = c
      }
    }
    assignments[i] = bestC
    dispersion += s.weight * Math.max(0, 1 - bestSim)
  }

  return { dispersion, assignments }
}

/**
 * Deterministic weighted spherical k-means (farthest-point seeding + EM iterations)
 * with model-agnostic relative spherical dispersion reduction.
 * Returns each cluster's unit centroid together with its peak recency freshness.
 */
function clusterWeightedCentroids(
  samples: WeightedVectorSample[],
  maxClusters = DEFAULT_MAX_CLUSTERS
): WeightedCentroid[] {
  if (samples.length === 0) return []
  const single = computeWeightedCentroid(samples)
  if (!single) return []
  const singleEntry: WeightedCentroid = {
    vector: single,
    freshness: maxSampleWeight(samples),
  }
  if (samples.length < MIN_SAMPLES_FOR_SPLIT || maxClusters <= 1) {
    return [singleEntry]
  }

  let bestCentroids: WeightedCentroid[] = [singleEntry]
  let prevDispersion = sphericalDispersion(samples, [single]).dispersion
  if (prevDispersion <= MIN_DISPERSION_EPS) return bestCentroids

  const maxK = Math.min(
    maxClusters,
    Math.floor(samples.length / MIN_CLUSTER_SIZE)
  )

  for (let k = MIN_CLUSTER_SIZE; k <= maxK; k += 1) {
    // 1. Deterministic farthest-point seeding (start from highest-weight sample)
    let firstIdx = 0
    for (let i = 1; i < samples.length; i += 1) {
      if (samples[i].weight > samples[firstIdx].weight) firstIdx = i
    }
    const seeds: Float32Array[] = [samples[firstIdx].vector]

    while (seeds.length < k) {
      let farthestIdx = -1
      let lowestMaxSim = Infinity
      for (let i = 0; i < samples.length; i += 1) {
        let maxSimToSeeds = -Infinity
        for (const seed of seeds) {
          const sim = cosineSimilarity(samples[i].vector, seed)
          if (sim > maxSimToSeeds) maxSimToSeeds = sim
        }
        if (maxSimToSeeds < lowestMaxSim) {
          lowestMaxSim = maxSimToSeeds
          farthestIdx = i
        }
      }
      if (farthestIdx === -1) break
      seeds.push(samples[farthestIdx].vector)
    }

    if (seeds.length < k) break

    // 2. Fixed iterations of weighted spherical k-means
    let centroids = seeds
    let assignments: number[] = []
    let dispersion = prevDispersion

    for (let iter = 0; iter < KMEANS_EM_ITERATIONS; iter += 1) {
      const step = sphericalDispersion(samples, centroids)
      assignments = step.assignments
      dispersion = step.dispersion

      const buckets: WeightedVectorSample[][] = Array.from(
        { length: k },
        () => []
      )
      for (let i = 0; i < samples.length; i += 1) {
        buckets[assignments[i]].push(samples[i])
      }

      const nextCentroids: Float32Array[] = []
      let valid = true
      for (const b of buckets) {
        if (b.length === 0) {
          valid = false
          break
        }
        const c = computeWeightedCentroid(b)
        if (!c) {
          valid = false
          break
        }
        nextCentroids.push(c)
      }
      if (!valid) break
      centroids = nextCentroids
    }

    const finalStep = sphericalDispersion(samples, centroids)
    dispersion = finalStep.dispersion
    assignments = finalStep.assignments

    // Verify every cluster meets the minimum cluster size and compute freshness from final assignments
    const finalBuckets: WeightedVectorSample[][] = Array.from(
      { length: k },
      () => []
    )
    for (let i = 0; i < samples.length; i += 1) {
      finalBuckets[assignments[i]].push(samples[i])
    }
    const allHaveMinSize = finalBuckets.every((b) => b.length >= MIN_CLUSTER_SIZE)

    if (
      allHaveMinSize &&
      dispersion <= prevDispersion * RELATIVE_DISPERSION_THRESHOLD
    ) {
      bestCentroids = centroids.map((vec, idx) => ({
        vector: vec,
        freshness: maxSampleWeight(finalBuckets[idx] ?? samples),
      }))
      prevDispersion = dispersion
    } else {
      break
    }
  }

  return bestCentroids
}

export function clusterWeightedVectors(
  samples: WeightedVectorSample[],
  maxClusters = DEFAULT_MAX_CLUSTERS
): Float32Array[] {
  return clusterWeightedCentroids(samples, maxClusters).map((c) => c.vector)
}

/**
 * Builds recency-weighted, multi-interest taste centroids grouped by topic
 * with automatic intra-topic sub-clustering.
 */
export function buildMultiInterestTasteProfile(
  samples: TasteFeedbackSample[],
  nowMs = Date.now()
): MultiInterestTasteProfile {
  const posByTopic = new Map<string, WeightedVectorSample[]>()
  const negByTopic = new Map<string, WeightedVectorSample[]>()

  for (const s of samples) {
    const bucketKey = s.topicId ?? '__unassigned__'
    const weight = computeRecencyWeight(s.timestampIso, nowMs)
    const entry: WeightedVectorSample = { vector: s.vector, weight }

    const map = s.polarity === 1 ? posByTopic : negByTopic
    let list = map.get(bucketKey)
    if (!list) {
      list = []
      map.set(bucketKey, list)
    }
    list.push(entry)
  }

  const positiveWeighted: WeightedCentroid[] = []
  for (const group of posByTopic.values()) {
    positiveWeighted.push(
      ...clusterWeightedCentroids(group, MAX_POSITIVE_CLUSTERS_PER_TOPIC)
    )
  }

  const negativeWeighted: WeightedCentroid[] = []
  for (const group of negByTopic.values()) {
    negativeWeighted.push(
      ...clusterWeightedCentroids(group, MAX_NEGATIVE_CLUSTERS_PER_TOPIC)
    )
  }

  return {
    positiveCentroids: positiveWeighted.map((c) => c.vector),
    negativeCentroids: negativeWeighted.map((c) => c.vector),
    positiveWeighted,
    negativeWeighted,
    clusterCount: positiveWeighted.length,
  }
}

/**
 * Recency-aware max-pool cosine affinity across all active interest centroids.
 * When WeightedCentroids are provided, each cluster's cosine similarity is scaled
 * by its peak recency freshness so abandoned topics naturally fade during taste pivots.
 */
export function scoreMaxCentroidAffinity(
  vec: Float32Array | undefined,
  centroids: Array<Float32Array | WeightedCentroid>
): number {
  if (!vec || centroids.length === 0) return 0
  let best = 0
  for (const c of centroids) {
    const sim =
      c instanceof Float32Array
        ? Math.max(0, cosineSimilarity(vec, c))
        : Math.max(0, cosineSimilarity(vec, c.vector)) * c.freshness
    if (sim > best) best = sim
  }
  return best
}
