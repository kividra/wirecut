import {
  ADAPTIVE_GATE_Z,
  CROSS_ENCODER_BG_MAX_PAIRS,
  IMPRESSION_FATIGUE_MIN_VIEWS,
  MAX_CURATED_AGE_DAYS,
  MAX_FEED_AGE_DAYS,
  MAX_RESEARCH_AGE_DAYS,
  MUTED_TERM_MIN_CHARS,
  POSITIVE_TASTE_HISTORY_LIMIT,
  SNIPPET_MAX_CHARS,
  SNIPPET_MIN_CHARS,
  SOURCE_TRUST,
} from '../../shared/constants.ts'
import type {
  EmbeddingTextStrategy,
  ExplorationMode,
  RankingFeatureKey,
  RankingModelState,
  Topic,
} from '../../shared/types.ts'
import { type AppDatabase, buildSafeFtsMatchQuery } from '../db/database.ts'
import {
  DEFAULT_CROSS_ENCODER_MODEL,
  scorePairsWithCrossEncoder,
} from '../embeddings/crossEncoder.ts'
import {
  cosineSimilarity,
  embedTexts,
  getEmbeddingModelId,
  hashContent,
  resolveEffectiveEmbeddingConfig,
} from '../embeddings/provider.ts'
import {
  computeSeriesStats,
  fitRegularizedLogisticModel,
  type LabeledRankingSample,
  PRIOR_WEIGHTS,
  RANKING_FEATURE_KEYS,
  scoreWithModel,
  Z_SCORE_CLAMP,
  zNormalize,
} from './learner.ts'
import {
  classifyClusterContentKind,
  computeLensWeightedSignal,
  extractClusterSignals,
  type RawItemSignalRow,
} from './signals.ts'
import {
  buildMultiInterestTasteProfile,
  scoreMaxCentroidAffinity,
  type TasteFeedbackSample,
} from './tasteModel.ts'
import {
  type CompiledFacet,
  type CompiledTopicIntent,
  compileTopicIntent,
} from './topicCompiler.ts'

export const UNSEEN_ACTIVE_UNCERTAINTY = 0.25

const DEFAULT_SCORE_STD = 8
const MIN_SCORE_STD = 4
const MIN_UNGATED_STD_SAMPLE = 5
const SCORE_DECIMALS = 2
const SEMANTIC_DECIMALS = 4
const NEG_PHRASE_MIN_WORDS = 2
const NEG_PHRASE_MIN_CHARS = 8
const NEG_PHRASE_MAX_CHARS = 45
const CE_QUERY_DETAIL_MAX_CHARS = 220
const RICH_HTML_MAX_CHARS = 1200
const RICH_EXCERPT_MAX_CHARS = 600
const CONCISE_EXCERPT_MAX_CHARS = 240
const EMBED_INCREMENTAL_BATCH = 128
const BM25_MAX_FACET_TERMS = 8
const BM25_MAX_KEYWORDS = 6
const BM25_MATCH_LIMIT = 400
const FALLBACK_TOPIC_SIM_STD = 0.05
const MIN_TOPIC_SIM_SAMPLE = 4
const SEMANTIC_STD_FLOOR = 0.02
const MIN_SPREAD_STD = 0.01
const MIN_SPREAD_COUNT = 3
const MIN_CE_SPREAD_COUNT = 4
const MIN_CE_SPREAD_STD = 0.25
const CE_LOGIT_EPS = 1e-4
const MS_PER_HOUR = 3600000
const HOURS_PER_DAY = 24
const DEFAULT_UNKNOWN_AGE_HOURS = 24
const NOVELTY_LOOKBACK_DAYS = 14
const NOVELTY_PEER_CAP = 120
const NOVELTY_MIN_PEERS = 3
const MIN_CHANNEL_HEAT_SAMPLE = 5
const MIN_ANTI_DIST_GATE_SAMPLE = 10
const Z_GATE_OPPORTUNITY = -1
const Z_GATE_CURATED = -2
const Z_GATE_ANTI_MIN = 2
const Z_GATE_ANTI_CURATED_MARGIN = 2
const Z_GATE_ANTI_GENERAL_MARGIN = 1
const CE_BG_CANDIDATE_SCAN_LIMIT = 500

let crossEncoderInProgress = false

const UCB_SIGMA_SCALE: Record<ExplorationMode, number> = {
  off: 0,
  low: 0.25,
  balanced: 0.5,
  high: 0.9,
}

function resolveMaxAllowedAgeDays(
  hasCuratedSource: boolean,
  hasScoutedAggregator: boolean,
  isResearchTopic: boolean
): number {
  if (hasCuratedSource) return MAX_CURATED_AGE_DAYS
  if (isResearchTopic || hasScoutedAggregator) return MAX_RESEARCH_AGE_DAYS
  return MAX_FEED_AGE_DAYS
}

/**
 * Layer A — Source-Level UCB1 Optimism Bonus (interaction- & score-spread-aware).
 * Normalizes UCB1 by its theoretical ceiling sqrt(ln(N + e)) -> 1/sqrt(n_s + 1),
 * multiplied by a smooth confidence ramp ln(N+e)/(ln(N+e)+1) in [0.5, 1),
 * and scales in units of the corpus ungated score standard deviation `scoreStd`.
 */
export function computeSourceUcbBonus(
  sourceInteractions: number,
  totalInteractions: number,
  sourceStatus: 'trial' | 'active' | 'pinned' | 'decayed' | 'muted',
  mode: ExplorationMode,
  scoreStd = DEFAULT_SCORE_STD
): number {
  const sigmaScale = UCB_SIGMA_SCALE[mode] ?? 0
  if (sigmaScale <= 0 || scoreStd <= 0) return 0
  if (sourceStatus === 'decayed' || sourceStatus === 'muted' || sourceStatus === 'pinned') {
    return 0
  }

  const n = Math.max(0, sourceInteractions)
  const N = Math.max(0, totalInteractions)
  const logN = Math.log(N + Math.E)
  const confidenceRamp = logN / (logN + 1)
  const normalizedUncertainty = (1 / Math.sqrt(n + 1)) * confidenceRamp
  const maxBonus = sigmaScale * scoreStd

  if (sourceStatus === 'trial') {
    return Number((normalizedUncertainty * maxBonus).toFixed(SCORE_DECIMALS))
  }
  // Untested active source gets a smaller optimism nudge; once voted on, trust_score takes over
  if (sourceStatus === 'active' && n === 0) {
    return Number(
      (normalizedUncertainty * maxBonus * UNSEEN_ACTIVE_UNCERTAINTY).toFixed(
        SCORE_DECIMALS
      )
    )
  }
  return 0
}

export function extractNegativePhrases(
  antiInterestsText: string,
  mutedTerms: string[]
): string[] {
  const phrases = new Set<string>(
    mutedTerms
      .map((t) => t.trim().toLowerCase())
      .filter((t) => t.length >= MUTED_TERM_MIN_CHARS)
  )

  for (const rawClause of antiInterestsText.toLowerCase().split(/[,.;\n]+/)) {
    // Strip leading negative directives only; never split mid-clause on prepositions like
    // "without" (e.g. "slogans without data" must never mute "data" globally).
    const stripped = rawClause
      .trim()
      .replace(/^(no|avoid|exclude|hide|never|skip)\s+/i, '')
      .trim()
    if (!stripped || /\bwithout\b/i.test(stripped)) continue
    for (const sub of stripped.split(/\s+(?:or|and)\s+/)) {
      const term = sub.trim()
      const wordCount = term.split(/\s+/).filter(Boolean).length
      if (
        wordCount >= NEG_PHRASE_MIN_WORDS &&
        term.length >= NEG_PHRASE_MIN_CHARS &&
        term.length <= NEG_PHRASE_MAX_CHARS
      ) {
        phrases.add(term)
      }
    }
  }

  return Array.from(phrases)
}

export function buildTopicEmbeddingText(t: Topic): string {
  return compileTopicIntent(t).expandedTopicText
}

/**
 * Concise natural-language query for MS-MARCO Cross-Encoder (uses domain-expanded
 * focus facets when present so acronyms like "RSI" evaluate cleanly).
 */
function buildCrossEncoderQuery(
  t: Topic,
  compiled?: CompiledTopicIntent
): string {
  const c = compiled ?? compileTopicIntent(t)
  const desc = t.description.trim()
  const descLower = desc.toLowerCase()
  const extraFacets = c.facets
    .map((f) => f.canonical)
    .filter((term) => term && !descLower.includes(term.toLowerCase()))

  const parts: string[] = []
  if (desc && descLower !== t.name.trim().toLowerCase()) {
    parts.push(desc)
  }
  if (extraFacets.length > 0) {
    parts.push(extraFacets.join(', '))
  }
  const detail = parts.join(' — ').slice(0, CE_QUERY_DETAIL_MAX_CHARS)
  return detail ? `${t.name}: ${detail}` : t.name
}

/**
 * Parameter-free, score-spread-aware presentation fatigue for unread, unvoted,
 * unsaved stories scrolled past repeatedly across sessions:
 *   penalty = scoreStd * (1 - 1 / impressionsCount), bounded cleanly in (0, 1σ).
 * Never touches explicit taste learning.
 */
export function computeImpressionFatigue(
  impressionsCount: number,
  scoreStd: number
): number {
  if (impressionsCount < IMPRESSION_FATIGUE_MIN_VIEWS || scoreStd <= 0) return 0
  return Number(
    (scoreStd * (1 - 1 / impressionsCount)).toFixed(SCORE_DECIMALS)
  )
}

function stripHtmlToPlainText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function resolveEmbeddingTextMode(
  userStrategy?: EmbeddingTextStrategy
): EmbeddingTextStrategy {
  return userStrategy === 'rich' ? 'rich' : 'concise'
}

export function buildClusterEmbeddingText(
  title: string,
  snippet: string,
  opts?: {
    mode?: EmbeddingTextStrategy
    articleExcerpt?: string | null
    cleanHtml?: string | null
    extractionFallback?: boolean
  }
): string {
  const mode = opts?.mode ?? 'concise'
  const cleanSnippet = (snippet || '').slice(0, SNIPPET_MAX_CHARS).trim()
  const usableArticle = !opts?.extractionFallback
  const cleanExcerpt = usableArticle ? (opts?.articleExcerpt || '').trim() : ''

  if (mode === 'rich') {
    const htmlLead =
      usableArticle && opts?.cleanHtml
        ? stripHtmlToPlainText(opts.cleanHtml).slice(0, RICH_HTML_MAX_CHARS)
        : ''
    let body = cleanSnippet
    if (cleanExcerpt.length > body.length) {
      body = cleanExcerpt.slice(0, RICH_EXCERPT_MAX_CHARS)
    }
    if (htmlLead.length > body.length) {
      body = htmlLead
    }
    return body ? `${title}. ${body}` : title
  }

  // Concise mode (local ONNX bi-encoders & 22M Cross-Encoder):
  // Preserve dense title + RSS snippet; only use clean reader excerpt as fallback when snippet is missing/terse.
  let body = cleanSnippet
  if (body.length < SNIPPET_MIN_CHARS && cleanExcerpt.length > body.length) {
    body = cleanExcerpt.slice(0, CONCISE_EXCERPT_MAX_CHARS)
  }
  return body ? `${title}. ${body}` : title
}

function buildCrossEncoderPairHash(topicQuery: string, clusterText: string): string {
  return hashContent(`${topicQuery}\n---\n${clusterText}`)
}

export function getRankingModelState(appDb: AppDatabase): RankingModelState {
  const profile = appDb.getProfile()
  const activeCEModel =
    profile.embeddingConfig.crossEncoderModel || DEFAULT_CROSS_ENCODER_MODEL
  const row = appDb.getRankingModelRow()
  const weights: Record<RankingFeatureKey, number> = { ...PRIOR_WEIGHTS }
  if (row?.weights) {
    for (const k of RANKING_FEATURE_KEYS) {
      if (typeof row.weights[k] === 'number' && Number.isFinite(row.weights[k])) {
        weights[k] = row.weights[k]
      }
    }
  }

  let interestClusterCount = 0
  const posEntries = appDb.getPositiveFeedbackEntries(
    POSITIVE_TASTE_HISTORY_LIMIT
  )
  if (posEntries.length > 0) {
    const effCfg = resolveEffectiveEmbeddingConfig(
      profile.embeddingConfig,
      profile.llmConfig
    )
    const vecs = appDb.getEmbeddingsForClusterIds(
      posEntries.map((e) => e.id),
      getEmbeddingModelId(effCfg)
    )
    const samples: TasteFeedbackSample[] = []
    for (const entry of posEntries) {
      const vector = vecs.get(entry.id)
      if (!vector) continue
      samples.push({
        topicId: entry.primaryTopicId,
        vector,
        timestampIso: entry.interactionAt,
        polarity: 1,
      })
    }
    interestClusterCount = buildMultiInterestTasteProfile(samples).clusterCount
  }

  return {
    weights,
    priors: { ...PRIOR_WEIGHTS },
    bias: row?.bias ?? 0,
    positiveSamples: row?.positiveSamples ?? 0,
    negativeSamples: row?.negativeSamples ?? 0,
    crossEncoderCachedCount: appDb.getCrossEncoderCount(activeCEModel),
    crossEncoderModel: activeCEModel,
    interestClusterCount,
    updatedAt: row?.updatedAt ?? null,
  }
}

function loadActiveSignalRowsByCluster(
  appDb: AppDatabase
): Map<string, RawItemSignalRow[]> {
  const rows = appDb.db
    .prepare(
      `SELECT
         i.cluster_id,
         s.connector_type,
         s.name AS source_name,
         i.score_points,
         i.comment_count,
         i.raw_meta_json
       FROM items i
       JOIN sources s ON s.id = i.source_id
       WHERE s.status != 'muted'`
    )
    .all() as Array<Record<string, unknown>>

  const byCluster = new Map<string, RawItemSignalRow[]>()
  for (const r of rows) {
    const cid = String(r.cluster_id)
    const list = byCluster.get(cid) ?? []
    list.push({
      connectorType: String(r.connector_type),
      sourceName: String(r.source_name),
      scorePoints: Number(r.score_points ?? 0),
      commentCount: Number(r.comment_count ?? 0),
      rawMetaJson: r.raw_meta_json ? String(r.raw_meta_json) : null,
    })
    byCluster.set(cid, list)
  }
  return byCluster
}

export async function recomputeAllClusterScores(
  appDb: AppDatabase
): Promise<number> {
  const profile = appDb.getProfile()
  const topics = appDb.listTopics().filter((t) => t.enabled)
  const negativePhrases = extractNegativePhrases(
    profile.antiInterestsText,
    profile.mutedTerms
  )

  const rows = appDb.db
    .prepare(
      `SELECT
        c.id,
        c.canonical_url,
        c.representative_title,
        c.snippet,
        c.primary_topic_id,
        c.source_count,
        c.discussion_points,
        c.comment_count,
        c.published_at,
        c.read_at,
        c.feedback,
        c.feedback_at,
        c.saved_at,
        c.impressions_count,
        ac.excerpt AS article_excerpt,
        ac.clean_html AS article_html,
        MAX(s.trust_score) AS max_trust,
        MAX(CASE WHEN (s.status = 'pinned' OR s.scout_meta_json IS NOT NULL) AND s.connector_type IN ('rss', 'bluesky') THEN 1 ELSE 0 END) AS has_curated_source,
        MAX(CASE WHEN (s.status = 'pinned' OR s.scout_meta_json IS NOT NULL) AND s.connector_type NOT IN ('rss', 'bluesky') THEN 1 ELSE 0 END) AS has_scouted_aggregator,
        GROUP_CONCAT(DISTINCT i.source_id || '|' || s.status) AS source_meta,
        GROUP_CONCAT(DISTINCT s.topic_id) AS source_topic_ids,
        GROUP_CONCAT(DISTINCT s.connector_type) AS connector_types
       FROM clusters c
       JOIN items i ON i.cluster_id = c.id
       JOIN sources s ON s.id = i.source_id
       LEFT JOIN articles_cache ac
         ON ac.cluster_id = c.id AND ac.extraction_fallback = 0
       WHERE s.status != 'muted'
       GROUP BY c.id`
    )
    .all() as Array<Record<string, unknown>>

  if (rows.length === 0) return 0

  const explorationMode: ExplorationMode =
    profile.uiPrefs.explorationMode ?? 'low'
  const sourceInteractions = appDb.getSourceInteractionCounts()
  let totalInteractions = 0
  for (const count of sourceInteractions.values()) {
    totalInteractions += count
  }

  // 1. Compile topic intents & ensure bi-encoder embeddings exist for parent topics,
  //    focus facets, anti-interests, and clusters
  const effCfg = resolveEffectiveEmbeddingConfig(
    profile.embeddingConfig,
    profile.llmConfig
  )
  let activeModelId = getEmbeddingModelId(effCfg)
  const embedTextMode = resolveEmbeddingTextMode(effCfg.textStrategy)

  const compiledTopics = new Map<string, CompiledTopicIntent>()
  const topicVectors = new Map<string, Float32Array>()
  const topicDomainVectors = new Map<string, Float32Array>()
  const topicFacetVectors = new Map<
    string,
    Array<{ facet: CompiledFacet; vector: Float32Array }>
  >()
  const topicTexts = new Map<string, string>()
  const clusterVectors = new Map<string, Float32Array>()
  const clusterTexts = new Map<string, string>()
  const crossEncoderTexts = new Map<string, string>()
  let antiVector: Float32Array | null = null

  for (const t of topics) {
    const compiled = compileTopicIntent(t)
    compiledTopics.set(t.id, compiled)
    topicTexts.set(t.id, compiled.expandedTopicText)
  }
  for (const r of rows) {
    const id = String(r.id)
    const title = String(r.representative_title)
    const snippet = String(r.snippet ?? '')
    const articleExcerpt = r.article_excerpt ? String(r.article_excerpt) : null
    const cleanHtml = r.article_html ? String(r.article_html) : null

    clusterTexts.set(
      id,
      buildClusterEmbeddingText(title, snippet, {
        mode: embedTextMode,
        articleExcerpt,
        cleanHtml,
      })
    )
    // Local 22M Cross-Encoder always uses concise dense text (never long HTML prose)
    crossEncoderTexts.set(
      id,
      buildClusterEmbeddingText(title, snippet, {
        mode: 'concise',
        articleExcerpt,
      })
    )
  }

  let hasRemainingUnembedded = false
  try {
    const cachedTopics = appDb.getEmbeddingsMap('topic', activeModelId)
    const missingTopicEntries: Array<{
      id: string
      text: string
      hash: string
      parentTopicId?: string
      facet?: CompiledFacet
      isDomainVec?: boolean
    }> = []

    for (const t of topics) {
      const text = topicTexts.get(t.id)!
      const h = hashContent(text)
      const hit = cachedTopics.get(t.id)
      if (hit && hit.contentHash === h) {
        topicVectors.set(t.id, hit.vector)
      } else {
        missingTopicEntries.push({ id: t.id, text, hash: h })
      }

      const domainEntityId = `${t.id}::domain`
      const domainText = `${t.name}. Conferences, workshops, call for papers, fellowships, grants, prizes, challenges, and frontier updates.`
      const dh = hashContent(domainText)
      const dHit = cachedTopics.get(domainEntityId)
      if (dHit && dHit.contentHash === dh) {
        topicDomainVectors.set(t.id, dHit.vector)
      } else {
        missingTopicEntries.push({
          id: domainEntityId,
          text: domainText,
          hash: dh,
          parentTopicId: t.id,
          isDomainVec: true,
        })
      }

      const compiled = compiledTopics.get(t.id)!
      for (let idx = 0; idx < compiled.facets.length; idx += 1) {
        const facet = compiled.facets[idx]
        const facetEntityId = `${t.id}::facet::${idx}`
        const facetText = `${t.name}. ${facet.expandedTerms.join(', ')}.`
        const fh = hashContent(facetText)
        const fHit = cachedTopics.get(facetEntityId)
        if (fHit && fHit.contentHash === fh) {
          const list = topicFacetVectors.get(t.id) ?? []
          list.push({ facet, vector: fHit.vector })
          topicFacetVectors.set(t.id, list)
        } else {
          missingTopicEntries.push({
            id: facetEntityId,
            text: facetText,
            hash: fh,
            parentTopicId: t.id,
            facet,
          })
        }
      }
    }

    if (missingTopicEntries.length > 0) {
      const res = await embedTexts(
        missingTopicEntries.map((m) => m.text),
        profile.embeddingConfig,
        profile.llmConfig,
        'query'
      )
      activeModelId = res.modelId
      appDb.saveEmbeddingsBatch(
        missingTopicEntries.map((m, idx) => ({
          entityType: 'topic',
          entityId: m.id,
          modelId: res.modelId,
          contentHash: m.hash,
          vector: res.vectors[idx],
        }))
      )
      missingTopicEntries.forEach((m, idx) => {
        const vec = res.vectors[idx]
        if (!vec) return
        if (m.parentTopicId && m.isDomainVec) {
          topicDomainVectors.set(m.parentTopicId, vec)
        } else if (m.parentTopicId && m.facet) {
          const list = topicFacetVectors.get(m.parentTopicId) ?? []
          list.push({ facet: m.facet, vector: vec })
          topicFacetVectors.set(m.parentTopicId, list)
        } else {
          topicVectors.set(m.id, vec)
        }
      })
    }

    // Anti-interest embedding
    if (profile.antiInterestsText.trim().length > 0) {
      const antiHash = hashContent(profile.antiInterestsText.trim())
      const cachedAnti = appDb
        .getEmbeddingsMap('anti_interest', activeModelId)
        .get('global')
      if (cachedAnti && cachedAnti.contentHash === antiHash) {
        antiVector = cachedAnti.vector
      } else {
        const res = await embedTexts(
          [profile.antiInterestsText.trim()],
          profile.embeddingConfig,
          profile.llmConfig,
          'query'
        )
        activeModelId = res.modelId
        antiVector = res.vectors[0] ?? null
        if (antiVector) {
          appDb.saveEmbeddingsBatch([
            {
              entityType: 'anti_interest',
              entityId: 'global',
              modelId: res.modelId,
              contentHash: antiHash,
              vector: antiVector,
            },
          ])
        }
      }
    }

    // Cluster embeddings (cached by content hash; newest-first incremental chunks of 128)
    const queriedClusterModelId = activeModelId
    const cachedClusters = appDb.getEmbeddingsMap('cluster', queriedClusterModelId)
    const missingClusters: Array<{
      id: string
      text: string
      hash: string
      publishedMs: number
    }> = []

    for (const r of rows) {
      const id = String(r.id)
      const text = clusterTexts.get(id)!
      const h = hashContent(text)
      const hit = cachedClusters.get(id)
      if (hit && hit.contentHash === h) {
        clusterVectors.set(id, hit.vector)
      } else {
        const pubMs = new Date(String(r.published_at)).getTime()
        missingClusters.push({
          id,
          text,
          hash: h,
          publishedMs: Number.isNaN(pubMs) ? 0 : pubMs,
        })
      }
    }

    if (missingClusters.length > 0) {
      missingClusters.sort((a, b) => b.publishedMs - a.publishedMs)
      const batch = missingClusters.slice(0, EMBED_INCREMENTAL_BATCH)
      const res = await embedTexts(
        batch.map((m) => m.text),
        profile.embeddingConfig,
        profile.llmConfig,
        'document'
      )
      activeModelId = res.modelId
      appDb.saveEmbeddingsBatch(
        batch.map((m, idx) => ({
          entityType: 'cluster',
          entityId: m.id,
          modelId: res.modelId,
          contentHash: m.hash,
          vector: res.vectors[idx],
        }))
      )
      batch.forEach((m, idx) => clusterVectors.set(m.id, res.vectors[idx]))
      // Only continue embedding in the background when vectors were persisted under the same
      // model ID that future passes query (prevents spinning if a remote provider fell back locally).
      if (
        missingClusters.length > EMBED_INCREMENTAL_BATCH &&
        res.modelId === queriedClusterModelId
      ) {
        hasRemainingUnembedded = true
      }
    }
  } catch (err) {
    console.warn(
      '[Wirecut] Semantic embedding step failed, using BM25 fallback:',
      err
    )
  }

  // 2. Build Recency-Weighted Multi-Interest Taste Profile (strictly explicit feedback)
  const nowMs = Date.now()
  const tasteSamples: TasteFeedbackSample[] = []
  for (const r of rows) {
    const vec = clusterVectors.get(String(r.id))
    if (!vec) continue
    const fb = Number(r.feedback ?? 0)
    const timestampIso =
      (r.feedback_at ? String(r.feedback_at) : null) ??
      (r.saved_at ? String(r.saved_at) : null) ??
      (r.read_at ? String(r.read_at) : null) ??
      (r.published_at ? String(r.published_at) : null)
    const topicId = r.primary_topic_id ? String(r.primary_topic_id) : null
    if (fb === 1 || r.saved_at) {
      tasteSamples.push({
        topicId,
        vector: vec,
        timestampIso,
        polarity: 1,
      })
    } else if (fb === -1) {
      tasteSamples.push({
        topicId,
        vector: vec,
        timestampIso,
        polarity: -1,
      })
    }
  }
  const tasteProfile = buildMultiInterestTasteProfile(tasteSamples, nowMs)

  // 3. Phrase-aware FTS5 BM25 auxiliary boost (with compiled expanded facet terms)
  const bm25ByCluster = new Map<string, Map<string, number>>()
  for (const topic of topics) {
    const compiled = compiledTopics.get(topic.id)
    const facetTerms = compiled
      ? compiled.facets
          .flatMap((f) => f.expandedTerms)
          .slice(0, BM25_MAX_FACET_TERMS)
      : []
    const queryBag = [
      topic.name,
      ...facetTerms,
      ...topic.keywords.slice(0, BM25_MAX_KEYWORDS),
    ].join(' ')
    const ftsQuery = buildSafeFtsMatchQuery(queryBag)
    if (!ftsQuery) continue

    const matches = appDb.db
      .prepare(
        `SELECT cluster_id, bm25(clusters_fts) AS rank_val
         FROM clusters_fts
         WHERE clusters_fts MATCH ?
         LIMIT ?`
      )
      .all(ftsQuery, BM25_MATCH_LIMIT) as Array<{
      cluster_id: string
      rank_val: number
    }>

    const maxAbsRank = matches.reduce(
      (mx, m) => Math.max(mx, Math.abs(Number(m.rank_val))),
      0
    )
    if (maxAbsRank <= 0) continue

    for (const m of matches) {
      let inner = bm25ByCluster.get(m.cluster_id)
      if (!inner) {
        inner = new Map<string, number>()
        bm25ByCluster.set(m.cluster_id, inner)
      }
      inner.set(topic.id, Math.abs(Number(m.rank_val)) / maxAbsRank)
    }
  }

  // 4. Load cached Cross-Encoder scores (#4)
  const activeCEModel =
    profile.embeddingConfig.crossEncoderModel || DEFAULT_CROSS_ENCODER_MODEL
  const crossEncoderCache = appDb.getCrossEncoderScoresMap(activeCEModel)

  // 5. Extract raw per-cluster signals for Distribution-Calibrated Normalization (#1)
  const hasSemantic = topicVectors.size > 0 && clusterVectors.size > 0

  interface ClusterSignalDraft {
    id: string
    bestTopic: Topic | null
    kindAllowedByTopic: boolean
    isOpportunity: boolean
    rawSemantic: number
    crossEncoderProb: number | null
    posSim: number
    negSim: number
    antiSim: number
    rawTrust: number
    rawFreshness: number
    ageDays: number
    isResearchTopic: boolean
    rawCorroborationHeat: number
    hasCommunityHeat: boolean
    isUnvettedPreprint: boolean
    primaryConnector: string
    sourceCount: number
    sourceMetaRaw: string
    hasCuratedSource: boolean
    hasScoutedAggregator: boolean
    impressionsCount: number
    read: boolean
    mutedHit: boolean
    feedback: number
    saved: boolean
  }

  const drafts: ClusterSignalDraft[] = []
  const signalRowsByCluster = loadActiveSignalRowsByCluster(appDb)

  // Compute one global similarity spread across all (cluster, topic) pairs so
  // source-topic provenance tie-breaking scales cleanly with any embedding model's geometry
  // without per-topic z-score distortion when one topic has fewer matching sources.
  let globalTopicSimStd = FALLBACK_TOPIC_SIM_STD
  if (hasSemantic && topics.length > 1) {
    const allTopicSims: number[] = []
    for (const topic of topics) {
      const tVec = topicVectors.get(topic.id)
      if (!tVec) continue
      for (const cVec of clusterVectors.values()) {
        allTopicSims.push(cosineSimilarity(cVec, tVec))
      }
    }
    if (allTopicSims.length >= MIN_TOPIC_SIM_SAMPLE) {
      globalTopicSimStd = Math.max(
        computeSeriesStats(allTopicSims).std,
        SEMANTIC_STD_FLOOR
      )
    }
  }

  for (const r of rows) {
    const id = String(r.id)
    const canonicalUrl = String(r.canonical_url ?? '')
    const title = String(r.representative_title)
    const snippet = String(r.snippet ?? '')
    const haystack = `${title} ${snippet}`.toLowerCase()
    const cVec = clusterVectors.get(id)
    const cText = crossEncoderTexts.get(id) ?? title
    const sourceCount = Number(r.source_count ?? 1)
    const hasCuratedSource = Number(r.has_curated_source ?? 0) > 0
    const hasScoutedAggregator = Number(r.has_scouted_aggregator ?? 0) > 0
    const sourceTopicIds = new Set(
      String(r.source_topic_ids ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    )
    const sigRows = signalRowsByCluster.get(id) ?? []
    const extracted = extractClusterSignals(sigRows, sourceCount)
    const contentKind = classifyClusterContentKind(
      title,
      canonicalUrl,
      sigRows,
      extracted
    )

    const antiSim =
      cVec && antiVector ? Math.max(0, cosineSimilarity(cVec, antiVector)) : 0
    const posSim = scoreMaxCentroidAffinity(cVec, tasteProfile.positiveWeighted)
    const negSim = scoreMaxCentroidAffinity(cVec, tasteProfile.negativeWeighted)

    let bestTopic: Topic | null = null
    let bestSemantic = 0
    let bestWeighted = -Infinity
    let bestCrossProb: number | null = null
    let bestKindAllowed = true

    if (hasSemantic && cVec) {
      for (const topic of topics) {
        const tVec = topicVectors.get(topic.id)
        if (!tVec) continue
        const compiled = compiledTopics.get(topic.id)
        const topicSim = cosineSimilarity(cVec, tVec)
        const dVec = topicDomainVectors.get(topic.id)
        const domainSim = dVec ? cosineSimilarity(cVec, dVec) : topicSim
        const kindAllowed = compiled
          ? compiled.contentMix.enabledKinds.includes(contentKind)
          : true

        const facetEntries = topicFacetVectors.get(topic.id) ?? []
        let bestFacet: CompiledFacet | null = null
        let maxFacetSim = -1
        for (const entry of facetEntries) {
          const fSim = cosineSimilarity(cVec, entry.vector)
          if (fSim > maxFacetSim) {
            maxFacetSim = fSim
            bestFacet = entry.facet
          }
        }

        const facetBlendedSim =
          bestFacet !== null ? Math.max(topicSim, maxFacetSim) : topicSim
        const baseSim =
          contentKind === 'opportunity' && kindAllowed
            ? Math.max(facetBlendedSim, domainSim)
            : facetBlendedSim

        const useParentCeQuery =
          contentKind === 'opportunity' ||
          contentKind === 'industry_policy' ||
          hasCuratedSource
        const ceQuery =
          !useParentCeQuery && bestFacet
            ? bestFacet.queryText
            : buildCrossEncoderQuery(topic, compiled)
        const pairHash = buildCrossEncoderPairHash(ceQuery, cText)
        const ceHit = crossEncoderCache.get(`${topic.id}|${id}`)
        const ceProb =
          contentKind === 'opportunity'
            ? null
            : ceHit && ceHit.contentHash === pairHash
            ? ceHit.prob
            : null

        // Direct same-model similarity comparison with a 1σ_global provenance tie-breaker
        // (independent of topic.weight and immune to empty-topic z-score inflation).
        const baseSelection =
          baseSim +
          (sourceTopicIds.has(topic.id) ? globalTopicSimStd : 0) -
          (kindAllowed ? 0 : globalTopicSimStd)

        if (baseSelection > bestWeighted) {
          bestWeighted = baseSelection
          bestSemantic = baseSim
          bestTopic = topic
          bestCrossProb = ceProb
          bestKindAllowed = kindAllowed
        }
      }
    } else {
      const inner = bm25ByCluster.get(id)
      for (const topic of topics) {
        const compiled = compiledTopics.get(topic.id)
        const kindAllowed = compiled
          ? compiled.contentMix.enabledKinds.includes(contentKind)
          : true
        const bm = inner?.get(topic.id) ?? 0
        if (bm <= 0) continue
        const weighted = bm * topic.weight
        const beatsBest =
          bestTopic === null ||
          (kindAllowed && !bestKindAllowed) ||
          (kindAllowed === bestKindAllowed && weighted > bestWeighted)
        if (beatsBest) {
          bestWeighted = weighted
          bestSemantic = bm
          bestTopic = topic
          bestKindAllowed = kindAllowed
        }
      }
    }

    let mutedHit = false
    for (const neg of negativePhrases) {
      if (haystack.includes(neg)) {
        mutedHit = true
        break
      }
    }

    // Source trust already encodes pinning via SOURCE_TRUST.pinned (0.9) > active (0.7) > trial (0.5).
    const rawTrust = Number(r.max_trust ?? SOURCE_TRUST.trial)
    const sourceMetaRaw = String(r.source_meta ?? '')

    const publishedMs = new Date(String(r.published_at)).getTime()
    const ageHours = Math.max(
      0,
      Number.isNaN(publishedMs)
        ? DEFAULT_UNKNOWN_AGE_HOURS
        : (nowMs - publishedMs) / MS_PER_HOUR
    )
    const ageDays = ageHours / HOURS_PER_DAY
    const bestCompiled = bestTopic ? compiledTopics.get(bestTopic.id) : undefined
    const activeLens = bestCompiled?.effectiveLens ?? 'balanced'
    const isResearchTopic = Boolean(
      bestCompiled &&
        (bestCompiled.intent === 'research' || activeLens === 'researcher')
    )
    // Parameter-free monotonic freshness: -ln(1 + ageHours) compresses long tails smoothly
    // and adapts automatically to daily vs. monthly topic cadences via per-topic z-normalization.
    const rawFreshness = -Math.log1p(ageHours)

    const rawCorroborationHeat = computeLensWeightedSignal(
      extracted,
      activeLens
    )
    const isUnvettedPreprint = extracted.isUnvettedPreprint
    const hasCommunityHeat = extracted.hasExternalSignal
    const primaryConnector =
      sigRows[0]?.connectorType ??
      String(r.connector_types ?? '').split(',')[0] ??
      'rss'

    drafts.push({
      id,
      bestTopic,
      kindAllowedByTopic: bestKindAllowed,
      isOpportunity: contentKind === 'opportunity',
      rawSemantic: bestSemantic,
      crossEncoderProb: bestCrossProb,
      posSim,
      negSim,
      antiSim,
      rawTrust,
      rawFreshness,
      ageDays,
      isResearchTopic,
      rawCorroborationHeat,
      hasCommunityHeat,
      isUnvettedPreprint,
      primaryConnector,
      sourceCount,
      sourceMetaRaw,
      hasCuratedSource,
      hasScoutedAggregator,
      impressionsCount: Number(r.impressions_count ?? 0),
      read: Boolean(r.read_at),
      mutedHit,
      feedback: Number(r.feedback ?? 0),
      saved: Boolean(r.saved_at),
    })
  }

  // Compute local ONNX embedding novelty (1 - mean top-2 similarity to recent peers)
  // Demotes derivative near-duplicate rehashes across any domain while rewarding distinct angles
  const recentPeerVecs: Array<{ id: string; vec: Float32Array }> = []
  if (hasSemantic && clusterVectors.size >= NOVELTY_MIN_PEERS) {
    const sortedByRecency = [...drafts]
      .filter(
        (d) => d.ageDays <= NOVELTY_LOOKBACK_DAYS && clusterVectors.has(d.id)
      )
      .sort((a, b) => a.ageDays - b.ageDays)
      .slice(0, NOVELTY_PEER_CAP)
    for (const d of sortedByRecency) {
      const v = clusterVectors.get(d.id)
      if (v) recentPeerVecs.push({ id: d.id, vec: v })
    }
  }
  const rawNoveltyById = new Map<string, number>()
  if (recentPeerVecs.length >= NOVELTY_MIN_PEERS) {
    for (const d of drafts) {
      const v = clusterVectors.get(d.id)
      if (!v) continue
      let top1 = 0
      let top2 = 0
      for (const peer of recentPeerVecs) {
        if (peer.id === d.id) continue
        const sim = cosineSimilarity(v, peer.vec)
        if (sim > top1) {
          top2 = top1
          top1 = sim
        } else if (sim > top2) {
          top2 = sim
        }
      }
      const avgNearest = top2 > 0 ? (top1 + top2) / 2 : top1
      rawNoveltyById.set(d.id, Math.max(0, 1 - avgNearest))
    }
  }

  // Compute corpus statistics for Distribution-Calibrated Normalization (#1).
  // When embeddings are active, restrict cosine stats to embedded drafts so
  // unembedded BM25-fallback rows (which sit on a different scale) never distort mean/std.
  const restrictSemanticStatsToEmbedded = hasSemantic && clusterVectors.size > 0
  const semanticStatDrafts = restrictSemanticStatsToEmbedded
    ? drafts.filter((d) => clusterVectors.has(d.id))
    : drafts
  const semanticStats = computeSeriesStats(
    semanticStatDrafts.map((d) => d.rawSemantic)
  )
  const topicSemanticBuckets = new Map<string, number[]>()
  for (const d of semanticStatDrafts) {
    if (!d.bestTopic) continue
    const arr = topicSemanticBuckets.get(d.bestTopic.id) ?? []
    arr.push(d.rawSemantic)
    topicSemanticBuckets.set(d.bestTopic.id, arr)
  }
  const topicSemanticStats = new Map<
    string,
    { count: number; stats: ReturnType<typeof computeSeriesStats> }
  >()
  for (const [tid, vals] of topicSemanticBuckets.entries()) {
    topicSemanticStats.set(tid, {
      count: vals.length,
      stats: computeSeriesStats(vals),
    })
  }

  // Per-topic Cross-Encoder logit normalization so partially cross-encoded corpora
  // never suffer a scale mismatch where low-probability scientific MS-MARCO scores
  // are systematically punished below unscored bi-encoder items.
  const toCeLogit = (prob: number): number => {
    const p = Math.max(CE_LOGIT_EPS, Math.min(1 - CE_LOGIT_EPS, prob))
    return Math.log(p / (1 - p))
  }
  const allCeLogits: number[] = []
  const topicCeBuckets = new Map<string, number[]>()
  for (const d of drafts) {
    if (d.crossEncoderProb === null) continue
    const logit = toCeLogit(d.crossEncoderProb)
    allCeLogits.push(logit)
    if (d.bestTopic) {
      const arr = topicCeBuckets.get(d.bestTopic.id) ?? []
      arr.push(logit)
      topicCeBuckets.set(d.bestTopic.id, arr)
    }
  }
  const globalCeStats = {
    count: allCeLogits.length,
    stats: computeSeriesStats(allCeLogits),
  }
  const topicCeStats = new Map<
    string,
    { count: number; stats: ReturnType<typeof computeSeriesStats> }
  >()
  for (const [tid, vals] of topicCeBuckets.entries()) {
    topicCeStats.set(tid, {
      count: vals.length,
      stats: computeSeriesStats(vals),
    })
  }

  const posStats = computeSeriesStats(drafts.map((d) => d.posSim))
  const negStats = computeSeriesStats(drafts.map((d) => d.negSim))
  const antiStats = computeSeriesStats(drafts.map((d) => d.antiSim))
  const trustStats = computeSeriesStats(drafts.map((d) => d.rawTrust))
  const freshStats = computeSeriesStats(drafts.map((d) => d.rawFreshness))
  const topicFreshBuckets = new Map<string, number[]>()
  for (const d of drafts) {
    if (!d.bestTopic) continue
    const arr = topicFreshBuckets.get(d.bestTopic.id) ?? []
    arr.push(d.rawFreshness)
    topicFreshBuckets.set(d.bestTopic.id, arr)
  }
  const topicFreshStats = new Map<
    string,
    { count: number; stats: ReturnType<typeof computeSeriesStats> }
  >()
  for (const [tid, vals] of topicFreshBuckets.entries()) {
    topicFreshStats.set(tid, {
      count: vals.length,
      stats: computeSeriesStats(vals),
    })
  }
  const noveltyStats = computeSeriesStats(Array.from(rawNoveltyById.values()))
  const heatCandidates = drafts
    .filter((d) => d.hasCommunityHeat || d.isUnvettedPreprint)
    .map((d) => d.rawCorroborationHeat)
  const heatStats = computeSeriesStats(
    heatCandidates.length > 0
      ? heatCandidates
      : drafts.map((d) => d.rawCorroborationHeat)
  )

  // Per-channel engagement normalization so high-volume point scales (HN 500 pts)
  // never drown out smaller-scale communities (Lobsters 25 pts, Reddit 40 pts, Bluesky 15 likes)
  const PER_CHANNEL_ENGAGEMENT_TYPES = new Set([
    'hackernews',
    'lobsters',
    'reddit',
    'bluesky',
  ])
  const channelHeatBuckets = new Map<string, number[]>()
  for (const d of drafts) {
    if (
      d.hasCommunityHeat &&
      d.sourceCount === 1 &&
      PER_CHANNEL_ENGAGEMENT_TYPES.has(d.primaryConnector)
    ) {
      const arr = channelHeatBuckets.get(d.primaryConnector) ?? []
      arr.push(d.rawCorroborationHeat)
      channelHeatBuckets.set(d.primaryConnector, arr)
    }
  }
  const channelHeatStats = new Map<string, ReturnType<typeof computeSeriesStats>>()
  for (const [conn, vals] of channelHeatBuckets.entries()) {
    if (vals.length >= MIN_CHANNEL_HEAT_SAMPLE) {
      channelHeatStats.set(conn, computeSeriesStats(vals))
    }
  }

  const hasUsableSpread = (
    entry:
      | { count: number; stats: ReturnType<typeof computeSeriesStats> }
      | undefined,
    minCount = MIN_SPREAD_COUNT,
    minStd = MIN_SPREAD_STD
  ): boolean =>
    Boolean(entry && entry.count >= minCount && entry.stats.std > minStd)

  const featureVectors = new Map<string, Record<RankingFeatureKey, number>>()
  const normalizedZById = new Map<
    string,
    { semanticZ: number; antiZ: number; hasTopicSpread: boolean }
  >()
  const labeledSamples: LabeledRankingSample[] = []

  for (const d of drafts) {
    const tStatsEntry = d.bestTopic
      ? topicSemanticStats.get(d.bestTopic.id)
      : undefined
    const hasTopicSpread = hasUsableSpread(tStatsEntry)
    const activeSemStats = hasTopicSpread ? tStatsEntry!.stats : semanticStats
    // Smooth variance floor prevents near-identical cosine batches (std ~ 0.004)
    // from amplifying tiny phrasing wobble into extreme z-scores without an abrupt zero cliff.
    const isUnembeddedFallback =
      restrictSemanticStatsToEmbedded && !clusterVectors.has(d.id)
    const semanticZ = isUnembeddedFallback
      ? 0
      : zNormalize(d.rawSemantic, {
          mean: activeSemStats.mean,
          std: Math.max(activeSemStats.std, SEMANTIC_STD_FLOOR),
        })
    const antiZ = zNormalize(d.antiSim, {
      mean: antiStats.mean,
      std: Math.max(antiStats.std, SEMANTIC_STD_FLOOR),
    })
    normalizedZById.set(d.id, { semanticZ, antiZ, hasTopicSpread })

    const isScoutedOrCurated = d.hasCuratedSource || d.hasScoutedAggregator
    const tCeEntry = d.bestTopic ? topicCeStats.get(d.bestTopic.id) : undefined
    const activeCeEntry = hasUsableSpread(
      tCeEntry,
      MIN_CE_SPREAD_COUNT,
      MIN_CE_SPREAD_STD
    )
      ? tCeEntry!
      : hasUsableSpread(
            globalCeStats,
            MIN_CE_SPREAD_COUNT,
            MIN_CE_SPREAD_STD
          )
      ? globalCeStats
      : null
    // Zero-centered cross-encoder feature: missing values impute to the neutral
    // distribution mean (0) instead of double-counting semanticZ.
    const crossFeature =
      d.crossEncoderProb !== null
        ? activeCeEntry
          ? zNormalize(toCeLogit(d.crossEncoderProb), activeCeEntry.stats)
          : isScoutedOrCurated
          ? 0
          : Math.max(
              -Z_SCORE_CLAMP,
              Math.min(Z_SCORE_CLAMP, toCeLogit(d.crossEncoderProb))
            )
        : 0

    // On broad uncurated feeds with Cross-Encoder scores, damp positive trust/heat/novelty
    // by the calibrated Cross-Encoder probability so off-topic viral hits cannot override relevance.
    const relAmp =
      d.crossEncoderProb !== null && !isScoutedOrCurated
        ? d.crossEncoderProb
        : 1
    const rawTrustZ = zNormalize(d.rawTrust, trustStats)
    let rawHeatZ = 0
    if (d.hasCommunityHeat || d.isUnvettedPreprint) {
      const perConnStats =
        d.hasCommunityHeat && d.sourceCount === 1
          ? channelHeatStats.get(d.primaryConnector)
          : undefined
      rawHeatZ = zNormalize(d.rawCorroborationHeat, perConnStats ?? heatStats)
    }
    const rawNovelty = rawNoveltyById.get(d.id)
    const rawNoveltyZ =
      rawNovelty !== undefined ? zNormalize(rawNovelty, noveltyStats) : 0

    const tFreshEntry = d.bestTopic
      ? topicFreshStats.get(d.bestTopic.id)
      : undefined
    const activeFreshStats = hasUsableSpread(tFreshEntry)
      ? tFreshEntry!.stats
      : freshStats

    const features: Record<RankingFeatureKey, number> = {
      semanticRelevance: semanticZ * (d.bestTopic?.weight ?? 1),
      crossEncoderProb: crossFeature,
      positiveTaste:
        tasteProfile.positiveCentroids.length > 0
          ? zNormalize(d.posSim, posStats)
          : 0,
      negativeTaste:
        tasteProfile.negativeCentroids.length > 0
          ? zNormalize(d.negSim, negStats)
          : 0,
      // Only penalize anti-interest when anti-interest affinity actually exceeds topic affinity
      // so clean on-topic corpora never randomly penalize half of all valid articles above mean noise.
      antiInterest:
        antiVector && d.antiSim > d.rawSemantic ? Math.max(0, antiZ) : 0,
      sourceTrust: rawTrustZ > 0 ? rawTrustZ * relAmp : rawTrustZ,
      freshness: zNormalize(d.rawFreshness, activeFreshStats),
      corroborationHeat: rawHeatZ > 0 ? rawHeatZ * relAmp : rawHeatZ,
      // Gate positive novelty by relevance so off-topic outliers are never boosted,
      // while repetitive near-clones (rawNoveltyZ < 0) always receive the redundancy penalty
      novelty: rawNoveltyZ > 0 ? rawNoveltyZ * relAmp : rawNoveltyZ,
    }

    featureVectors.set(d.id, features)

    // Explicit-only training labels for the Online Regularized Learner (#2)
    // Upvote or Bookmark => 1, Downvote => 0, Opens/Unread => ignored
    if (d.feedback === 1 || d.saved) {
      labeledSamples.push({ features, label: 1 })
    } else if (d.feedback === -1) {
      labeledSamples.push({ features, label: 0 })
    }
  }

  // 6. Fit MAP L2-regularized Logistic Learner (#2) & persist to SQLite
  const fittedModel = fitRegularizedLogisticModel(labeledSamples, PRIOR_WEIGHTS)
  appDb.saveRankingModelRow({
    weights: fittedModel.weights,
    bias: fittedModel.bias,
    positiveSamples: fittedModel.positiveSamples,
    negativeSamples: fittedModel.negativeSamples,
  })

  // 7. Apply Scale-Free Outlier/Cross-Encoder Gate + Staleness Gate + Learned Score + UCB1 & Persist
  const useAntiDistGate =
    drafts.length >= MIN_ANTI_DIST_GATE_SAMPLE && antiStats.std > MIN_SPREAD_STD

  // Pass 7a: Compute gates and learned scores first so Layer A UCB1 scales with exact corpus scoreStd
  const evaluated = drafts.map((d) => {
    const features = featureVectors.get(d.id)!
    const { semanticZ, antiZ, hasTopicSpread } = normalizedZById.get(d.id)!
    const hasSpread =
      hasTopicSpread ||
      (drafts.length >= 2 && semanticStats.std > MIN_SPREAD_STD)

    let isGated = 0
    // Scale-free anti-interest dominance in z-score units (zero raw-cosine margins):
    // requires antiZ >= 2σ AND clear dominance over topic relevance (+2σ curated / +1σ general).
    const strongAntiHit =
      antiVector !== null &&
      (useAntiDistGate
        ? antiZ >= Z_GATE_ANTI_MIN &&
          antiZ >
            semanticZ +
              (d.hasCuratedSource
                ? Z_GATE_ANTI_CURATED_MARGIN
                : Z_GATE_ANTI_GENERAL_MARGIN)
        : !d.hasCuratedSource && d.antiSim > d.rawSemantic)

    const maxAllowedAgeDays = resolveMaxAllowedAgeDays(
      d.hasCuratedSource,
      d.hasScoutedAggregator,
      d.isResearchTopic
    )

    if (topics.length === 0 && d.feedback !== 1 && !d.saved) {
      isGated = 1
    } else if (topics.length > 0 && d.feedback !== 1 && !d.saved) {
      if (
        d.mutedHit ||
        strongAntiHit ||
        d.ageDays > maxAllowedAgeDays ||
        !d.kindAllowedByTopic ||
        !d.bestTopic
      ) {
        isGated = 1
      } else {
        const adaptiveZ =
          d.bestTopic.adaptiveThreshold ?? ADAPTIVE_GATE_Z.default
        if (d.isOpportunity && hasSemantic) {
          // Opportunities (CFPs, workshops, fellowships): only drop lower-tail outliers
          if (hasSpread && semanticZ < Z_GATE_OPPORTUNITY) isGated = 1
        } else if (d.hasCuratedSource) {
          // Dedicated curated publications (RSS/Bluesky): only drop 2σ lower-tail outliers
          if (hasSemantic && hasSpread && semanticZ < Z_GATE_CURATED) {
            isGated = 1
          }
        } else if (d.hasScoutedAggregator) {
          // Scouted multi-subfield aggregators (ArXiv categories, Lobsters tags, subreddits):
          // keep upper half (semanticZ >= 0) without MS-MARCO hard kill-switches
          if (hasSemantic && hasSpread && semanticZ < 0) isGated = 1
        } else if (d.crossEncoderProb !== null) {
          // Authoritative Cross-Encoder gate on uncurated broad firehoses:
          // default adaptiveZ = 0 maps to the natural logit >= 0 (prob >= 0.5) boundary.
          if (toCeLogit(d.crossEncoderProb) < adaptiveZ) isGated = 1
        } else if (hasSemantic && hasSpread) {
          // Pre-Cross-Encoder broad firehose fallback: corpus mean shifted by adaptive z-offset
          if (semanticZ < adaptiveZ) isGated = 1
        }
      }
    }

    const learnedScore = scoreWithModel(
      features,
      fittedModel.weights,
      fittedModel.bias
    )

    return { d, isGated, learnedScore }
  })

  const ungatedLearned = evaluated
    .filter((e) => e.isGated === 0)
    .map((e) => e.learnedScore)
  const scoreStd =
    ungatedLearned.length >= MIN_UNGATED_STD_SAMPLE
      ? Math.max(MIN_SCORE_STD, computeSeriesStats(ungatedLearned).std)
      : DEFAULT_SCORE_STD

  // Pass 7b: Apply spread-aware Layer A UCB1 bonus to ungated unvoted stories & persist
  let skippedForLiveMutation = false
  appDb.transaction(() => {
    // Re-read live enabled topic IDs inside the write transaction so a topic deleted
    // or paused while async embeddings were running never violates the FK constraint.
    const liveEnabledTopicIds = new Set(
      appDb
        .listTopics()
        .filter((t) => t.enabled)
        .map((t) => t.id)
    )
    const liveStateStmt = appDb.db.prepare(
      'SELECT feedback, saved_at FROM clusters WHERE id = ?'
    )
    const updateStmt = appDb.db.prepare(
      `UPDATE clusters
       SET primary_topic_id = ?, semantic_score = ?, is_gated = ?, tier1_score = ?, final_score = ?
       WHERE id = ?`
    )

    for (const { d, isGated, learnedScore } of evaluated) {
      const liveRow = liveStateStmt.get(d.id) as
        | { feedback: number; saved_at: string | null }
        | undefined
      if (!liveRow) continue
      if (
        Number(liveRow.feedback ?? 0) !== d.feedback ||
        Boolean(liveRow.saved_at) !== d.saved
      ) {
        skippedForLiveMutation = true
        continue
      }

      let ucbDelta = 0
      if (
        isGated === 0 &&
        d.feedback === 0 &&
        d.sourceMetaRaw &&
        explorationMode !== 'off'
      ) {
        const entries = d.sourceMetaRaw
          .split(',')
          .map((pair) => {
            const [srcId, status] = pair.split('|')
            return {
              srcId: srcId ?? '',
              status: (status ?? 'active') as
                | 'trial'
                | 'active'
                | 'pinned'
                | 'decayed'
                | 'muted',
            }
          })
          .filter((e) => e.srcId)

        const hasEstablished = entries.some(
          (e) => e.status === 'active' || e.status === 'pinned'
        )
        for (const entry of entries) {
          if (hasEstablished && entry.status === 'trial') continue
          const nS = sourceInteractions.get(entry.srcId) ?? 0
          const candidateBonus = computeSourceUcbBonus(
            nS,
            totalInteractions,
            entry.status,
            explorationMode,
            scoreStd
          )
          if (candidateBonus > ucbDelta) ucbDelta = candidateBonus
        }
      }

      const fatiguePenalty =
        isGated === 0 && !d.read && !d.saved && d.feedback === 0
          ? computeImpressionFatigue(d.impressionsCount, scoreStd)
          : 0

      // Preserve the clean model score in tier1_score so undoing a downvote restores it directly.
      const tier1 = learnedScore + ucbDelta - fatiguePenalty
      const feedbackBoost = d.feedback === 1 ? scoreStd : 0
      const finalScore =
        d.mutedHit || d.feedback === -1
          ? 0
          : Number(Math.max(0, tier1 + feedbackBoost).toFixed(SCORE_DECIMALS))
      const reportedSemantic =
        d.crossEncoderProb !== null &&
        !d.hasCuratedSource &&
        !d.hasScoutedAggregator
          ? d.crossEncoderProb
          : d.rawSemantic

      const topicStillLive = Boolean(
        d.bestTopic && liveEnabledTopicIds.has(d.bestTopic.id)
      )
      // Preserve primary_topic_id even when gated so "Show Filtered" on Topic tabs and
      // gated-story upvote rescue remain attached to the topic.
      const finalTopicId = topicStillLive ? d.bestTopic!.id : null
      const finalGated =
        isGated === 0 && d.bestTopic && !topicStillLive && d.feedback !== 1 && !d.saved
          ? 1
          : isGated

      updateStmt.run(
        finalTopicId,
        Number(Math.max(0, reportedSemantic).toFixed(SEMANTIC_DECIMALS)),
        finalGated,
        Number(tier1.toFixed(SCORE_DECIMALS)),
        finalScore,
        d.id
      )
    }
  })

  if (hasRemainingUnembedded || skippedForLiveMutation) {
    const continuationTimer = setTimeout(() => {
      void scheduleRecomputeClusterScores(appDb).catch(() => null)
    }, 100)
    continuationTimer.unref()
  }

  return rows.length
}

/**
 * Async background Top-K Cross-Encoder pass (#4):
 * Picks up to `maxPairsPerTopic` top bi-encoder candidates per enabled topic
 * that lack a fresh content-hashed score in `cross_encoder_scores`, scores them
 * locally with quantized ONNX `ms-marco-MiniLM-L-6-v2`, caches forever by hash,
 * and re-runs fast score/gate reconciliation.
 */
export async function runCrossEncoderBackgroundPass(
  appDb: AppDatabase,
  maxPairsPerTopic = CROSS_ENCODER_BG_MAX_PAIRS,
  maxTotalPairs?: number
): Promise<{ scoredPairs: number; modelId: string }> {
  if (crossEncoderInProgress) {
    return { scoredPairs: 0, modelId: DEFAULT_CROSS_ENCODER_MODEL }
  }
  crossEncoderInProgress = true

  try {
    const profile = appDb.getProfile()
    const activeCEModel =
      profile.embeddingConfig.crossEncoderModel || DEFAULT_CROSS_ENCODER_MODEL
    const topics = appDb.listTopics().filter((t) => t.enabled)
    if (topics.length === 0) {
      return { scoredPairs: 0, modelId: activeCEModel }
    }

    const effCfg = resolveEffectiveEmbeddingConfig(
      profile.embeddingConfig,
      profile.llmConfig
    )
    const embedModelId = getEmbeddingModelId(effCfg)
    const topicVecs = appDb.getEmbeddingsMap('topic', embedModelId)
    const clusterVecs = appDb.getEmbeddingsMap('cluster', embedModelId)
    const existingCE = appDb.getCrossEncoderScoresMap(activeCEModel)

    const clusterRows = appDb.db
      .prepare(
        `SELECT
           c.id,
           c.canonical_url,
           c.representative_title,
           c.snippet,
           c.published_at,
           ac.excerpt AS article_excerpt,
           MAX(CASE WHEN (s.status = 'pinned' OR s.scout_meta_json IS NOT NULL) AND s.connector_type IN ('rss', 'bluesky') THEN 1 ELSE 0 END) AS has_curated_source,
           MAX(CASE WHEN (s.status = 'pinned' OR s.scout_meta_json IS NOT NULL) AND s.connector_type NOT IN ('rss', 'bluesky') THEN 1 ELSE 0 END) AS has_scouted_aggregator
         FROM clusters c
         JOIN items i ON i.cluster_id = c.id
         JOIN sources s ON s.id = i.source_id
         LEFT JOIN articles_cache ac
           ON ac.cluster_id = c.id AND ac.extraction_fallback = 0
         WHERE c.feedback >= 0 AND s.status != 'muted'
         GROUP BY c.id
         ORDER BY c.published_at DESC
         LIMIT ?`
      )
      .all(CE_BG_CANDIDATE_SCAN_LIMIT) as Array<{
      id: string
      canonical_url: string
      representative_title: string
      snippet: string
      published_at: string
      article_excerpt: string | null
      has_curated_source: number
      has_scouted_aggregator: number
    }>

    const ceSignalByCluster = loadActiveSignalRowsByCluster(appDb)

    const nowMs = Date.now()
    const pending: Array<{
      topicId: string
      clusterId: string
      query: string
      document: string
      contentHash: string
    }> = []

    for (const topic of topics) {
      const compiled = compileTopicIntent(topic)
      const tVec = topicVecs.get(topic.id)?.vector
      const facetVecEntries: Array<{ facet: CompiledFacet; vector: Float32Array }> =
        []
      for (let idx = 0; idx < compiled.facets.length; idx += 1) {
        const vec = topicVecs.get(`${topic.id}::facet::${idx}`)?.vector
        if (vec) facetVecEntries.push({ facet: compiled.facets[idx], vector: vec })
      }
      const fallbackQuery = buildCrossEncoderQuery(topic, compiled)
      const isResearchTopic =
        compiled.intent === 'research' || compiled.effectiveLens === 'researcher'

      const candidates: Array<{
        clusterId: string
        doc: string
        query: string
        hash: string
        biSim: number
      }> = []

      for (const r of clusterRows) {
        const hasCuratedSource = Number(r.has_curated_source ?? 0) > 0
        const hasScoutedAggregator = Number(r.has_scouted_aggregator ?? 0) > 0
        const maxAllowedAgeDays = resolveMaxAllowedAgeDays(
          hasCuratedSource,
          hasScoutedAggregator,
          isResearchTopic
        )
        const pubMs = new Date(String(r.published_at)).getTime()
        const ageDays = Number.isNaN(pubMs)
          ? 1
          : Math.max(0, (nowMs - pubMs) / (HOURS_PER_DAY * MS_PER_HOUR))
        // Skip clusters beyond the cluster/topic staleness horizon so Cross-Encoder capacity goes to eligible candidates
        if (ageDays > maxAllowedAgeDays) continue

        const sigRows = ceSignalByCluster.get(r.id) ?? []
        const extracted = extractClusterSignals(sigRows, Math.max(1, sigRows.length))
        const cKind = classifyClusterContentKind(
          r.representative_title,
          r.canonical_url ?? '',
          sigRows,
          extracted
        )
        if (!compiled.contentMix.enabledKinds.includes(cKind)) continue
        if (cKind === 'opportunity') continue

        const doc = buildClusterEmbeddingText(
          r.representative_title,
          r.snippet ?? '',
          {
            mode: 'concise',
            articleExcerpt: r.article_excerpt,
          }
        )

        const cVec = clusterVecs.get(r.id)?.vector
        let biSim = 0
        let ceQuery = fallbackQuery
        if (tVec && cVec) {
          const topicSim = cosineSimilarity(cVec, tVec)
          let bestFacet: CompiledFacet | null = null
          let maxFacetSim = -1
          for (const entry of facetVecEntries) {
            const fSim = cosineSimilarity(cVec, entry.vector)
            if (fSim > maxFacetSim) {
              maxFacetSim = fSim
              bestFacet = entry.facet
            }
          }
          biSim =
            bestFacet !== null ? Math.max(topicSim, maxFacetSim) : topicSim
          if (bestFacet && cKind !== 'industry_policy' && !hasCuratedSource) {
            ceQuery = bestFacet.queryText
          }
        }

        const pairHash = buildCrossEncoderPairHash(ceQuery, doc)
        const cached = existingCE.get(`${topic.id}|${r.id}`)
        if (cached && cached.contentHash === pairHash) continue

        candidates.push({
          clusterId: r.id,
          doc,
          query: ceQuery,
          hash: pairHash,
          biSim,
        })
      }

      // Rank- & distribution-aware recall: when corpus exceeds maxPairsPerTopic,
      // skip below-mean bi-encoder candidates instead of using a raw cosine cutoff
      let shortlist = candidates
      if (candidates.length > maxPairsPerTopic) {
        const meanBiSim = computeSeriesStats(candidates.map((c) => c.biSim)).mean
        shortlist = candidates.filter((c) => c.biSim >= meanBiSim)
      }
      shortlist.sort((a, b) => b.biSim - a.biSim)
      for (const c of shortlist.slice(0, maxPairsPerTopic)) {
        pending.push({
          topicId: topic.id,
          clusterId: c.clusterId,
          query: c.query,
          document: c.doc,
          contentHash: c.hash,
        })
      }
    }

    const perTopicPending: Array<typeof pending> = []
    for (const topic of topics) {
      const topicBucket = pending.filter((p) => p.topicId === topic.id)
      if (topicBucket.length > 0) perTopicPending.push(topicBucket)
    }
    let batch = pending
    if (
      typeof maxTotalPairs === 'number' &&
      maxTotalPairs > 0 &&
      pending.length > maxTotalPairs
    ) {
      const interleaved: typeof pending = []
      let round = 0
      while (interleaved.length < maxTotalPairs) {
        let addedAny = false
        for (const bucket of perTopicPending) {
          if (round < bucket.length && interleaved.length < maxTotalPairs) {
            interleaved.push(bucket[round])
            addedAny = true
          }
        }
        if (!addedAny) break
        round += 1
      }
      batch = interleaved
    }

    if (batch.length === 0) {
      return { scoredPairs: 0, modelId: activeCEModel }
    }

    const probs = await scorePairsWithCrossEncoder(
      batch.map((p) => ({ query: p.query, document: p.document })),
      activeCEModel
    )

    appDb.saveCrossEncoderScoresBatch(
      batch.map((p, idx) => ({
        topicId: p.topicId,
        clusterId: p.clusterId,
        modelId: activeCEModel,
        contentHash: p.contentHash,
        prob: probs[idx] ?? 0,
      }))
    )

    // Recompute gates & learned scores immediately with the newly cached Cross-Encoder probabilities
    await scheduleRecomputeClusterScores(appDb)

    return {
      scoredPairs: batch.length,
      modelId: activeCEModel,
    }
  } catch (err) {
    if (
      !(err instanceof Error) ||
      !err.message.includes('database is not open')
    ) {
      console.warn('[Wirecut] Cross-Encoder background pass failed:', err)
    }
    return { scoredPairs: 0, modelId: DEFAULT_CROSS_ENCODER_MODEL }
  } finally {
    crossEncoderInProgress = false
  }
}

interface RecomputeQueueState {
  inFlight: Promise<number> | null
  pending: boolean
}

const recomputeQueueByDb = new WeakMap<AppDatabase, RecomputeQueueState>()

/**
 * Single-flight coalescing wrapper around recomputeAllClusterScores(appDb).
 * Guarantees at most one scoring pass runs at a time per database instance;
 * concurrent triggers coalesce into at most one follow-up pass.
 */
export function scheduleRecomputeClusterScores(
  appDb: AppDatabase
): Promise<number> {
  let state = recomputeQueueByDb.get(appDb)
  if (!state) {
    state = { inFlight: null, pending: false }
    recomputeQueueByDb.set(appDb, state)
  }

  if (state.inFlight) {
    state.pending = true
    return state.inFlight
  }

  const run = async (): Promise<number> => {
    let lastCount = 0
    try {
      do {
        state!.pending = false
        lastCount = await recomputeAllClusterScores(appDb)
      } while (state!.pending)
    } finally {
      state!.inFlight = null
    }
    return lastCount
  }

  state.inFlight = run()
  return state.inFlight
}

