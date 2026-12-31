import type { RankingFeatureKey } from '../../shared/types.ts'

export const RANKING_FEATURE_KEYS: ReadonlyArray<RankingFeatureKey> = [
  'semanticRelevance',
  'crossEncoderProb',
  'positiveTaste',
  'negativeTaste',
  'antiInterest',
  'sourceTrust',
  'freshness',
  'corroborationHeat',
  'novelty',
]

/**
 * Clean unit-variance priors shrunk toward under L2 regularization.
 * Because every feature is standardized (z-score clamped to [-3, 3]), these
 * priors directly represent relative importance on a comparable scale.
 */
export const PRIOR_WEIGHTS: Record<RankingFeatureKey, number> = {
  semanticRelevance: 1.35,
  crossEncoderProb: 1.55,
  positiveTaste: 0.45,
  negativeTaste: -0.75,
  antiInterest: -1.15,
  sourceTrust: 0.42,
  freshness: 0.78,
  corroborationHeat: 0.68,
  novelty: 0.38,
}

export interface FeatureStats {
  mean: number
  std: number
}

/**
 * Computes corpus mean & standard deviation for distribution-calibrated
 * z-score normalization (#1). Falls back to std=1 if variance is near zero.
 */
export function computeSeriesStats(values: number[]): FeatureStats {
  if (values.length === 0) return { mean: 0, std: 1 }
  let sum = 0
  for (const v of values) sum += v
  const mean = sum / values.length
  let varSum = 0
  for (const v of values) {
    const d = v - mean
    varSum += d * d
  }
  const std = Math.sqrt(varSum / Math.max(1, values.length))
  return { mean, std: std > 1e-4 ? std : 1 }
}

export function zNormalize(value: number, stats: FeatureStats): number {
  const z = (value - stats.mean) / stats.std
  return Math.max(-3, Math.min(3, z))
}

export function sigmoid(x: number): number {
  if (x >= 0) {
    const e = Math.exp(-x)
    return 1 / (1 + e)
  }
  const e = Math.exp(x)
  return e / (1 + e)
}

export interface LabeledRankingSample {
  features: Record<RankingFeatureKey, number>
  /** 1 for explicit upvote/bookmark, 0 for explicit downvote */
  label: 0 | 1
}

export interface FittedRankingModel {
  weights: Record<RankingFeatureKey, number>
  bias: number
  positiveSamples: number
  negativeSamples: number
}

/**
 * MAP L2-regularized logistic regression (#2) shrunk toward PRIOR_WEIGHTS.
 * - Trains strictly on explicit user feedback (upvotes/bookmarks vs downvotes).
 * - Cold-start safe: with 0 samples returns priors exactly; with few samples
 *   strong L2 shrinkage prevents overfitting while smoothly drifting weights
 *   as explicit feedback grows.
 */
export function fitRegularizedLogisticModel(
  samples: LabeledRankingSample[],
  priors: Record<RankingFeatureKey, number> = PRIOR_WEIGHTS,
  l2Lambda = 2.8
): FittedRankingModel {
  const weights: Record<RankingFeatureKey, number> = { ...priors }
  let bias = 0

  let posCount = 0
  let negCount = 0
  for (const s of samples) {
    if (s.label === 1) posCount += 1
    else negCount += 1
  }

  // Need at least 1 explicit label to nudge away from priors
  if (samples.length === 0) {
    return {
      weights,
      bias,
      positiveSamples: 0,
      negativeSamples: 0,
    }
  }

  // Mild class balancing so skewed upvote/downvote ratios stay stable
  const total = samples.length
  const posWeight = posCount > 0 ? Math.min(2.5, total / (2 * posCount)) : 1
  const negWeight = negCount > 0 ? Math.min(2.5, total / (2 * negCount)) : 1

  const lr = 0.08
  const iterations = 45

  for (let iter = 0; iter < iterations; iter += 1) {
    const grad: Record<RankingFeatureKey, number> = {
      semanticRelevance: 0,
      crossEncoderProb: 0,
      positiveTaste: 0,
      negativeTaste: 0,
      antiInterest: 0,
      sourceTrust: 0,
      freshness: 0,
      corroborationHeat: 0,
      novelty: 0,
    }
    let biasGrad = 0

    for (const s of samples) {
      let linear = bias
      for (const k of RANKING_FEATURE_KEYS) {
        const f = Number.isFinite(s.features[k]) ? s.features[k] : 0
        linear += weights[k] * f
      }
      const pred = sigmoid(linear)
      const err = (pred - s.label) * (s.label === 1 ? posWeight : negWeight)
      biasGrad += err
      for (const k of RANKING_FEATURE_KEYS) {
        const f = Number.isFinite(s.features[k]) ? s.features[k] : 0
        grad[k] += err * f
      }
    }

    const invN = 1 / Math.max(1, total)
    bias -= lr * (biasGrad * invN + (l2Lambda * invN) * bias)

    for (const k of RANKING_FEATURE_KEYS) {
      // L2 penalty pulls weights smoothly toward their clean prior
      const regGrad = (l2Lambda * invN) * (weights[k] - priors[k])
      weights[k] -= lr * (grad[k] * invN + regGrad)
      // Keep weights within sane interpretable bounds
      weights[k] = Math.max(-3.0, Math.min(3.5, weights[k]))
    }
  }

  for (const k of RANKING_FEATURE_KEYS) {
    weights[k] = Number(weights[k].toFixed(3))
  }
  bias = Number(bias.toFixed(3))

  return {
    weights,
    bias,
    positiveSamples: posCount,
    negativeSamples: negCount,
  }
}

export function scoreWithModel(
  features: Record<RankingFeatureKey, number>,
  weights: Record<RankingFeatureKey, number>,
  bias: number
): number {
  let linear = Number.isFinite(bias) ? bias : 0
  let weightNormSq = 0
  for (const k of RANKING_FEATURE_KEYS) {
    const w = Number.isFinite(weights[k]) ? weights[k] : PRIOR_WEIGHTS[k]
    const f = Number.isFinite(features[k]) ? features[k] : 0
    linear += w * f
    weightNormSq += w * w
  }
  // Weight-norm-aware temperature keeps logit spread invariant as learned weights evolve
  // (for PRIOR_WEIGHTS, ||w||_2 ≈ 2.78, preventing top-end sigmoid saturation)
  const temperature = Math.max(1.5, Math.sqrt(weightNormSq))
  return sigmoid(linear / temperature) * 100
}
