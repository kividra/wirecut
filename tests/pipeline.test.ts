import { describe, expect, it } from 'vitest'
import type { StoryCluster } from '../shared/types.ts'
import { isPureArxivCategoryList } from '../server/connectors/community.ts'
import { parseFeedPayload } from '../server/connectors/rss.ts'
import {
  AppDatabase,
  buildSafeFtsMatchQuery,
  extractKeywordsFromText,
} from '../server/db/database.ts'
import { createServerApp } from '../server/index.ts'
import { normalizeDeepArxivQuery } from '../server/pipeline/deepFetch.ts'
import {
  canonicalizeUrl,
  ingestSourceItems,
  titleJaccardSimilarity,
} from '../server/pipeline/clusterer.ts'
import { diversifyClusters } from '../server/pipeline/diversifier.ts'
import {
  buildClusterSignalBadges,
  computeLensWeightedSignal,
  extractClusterSignals,
} from '../server/pipeline/signals.ts'
import { compileTopicIntent } from '../server/pipeline/topicCompiler.ts'
import {
  fitRegularizedLogisticModel,
  PRIOR_WEIGHTS,
  scoreWithModel,
} from '../server/pipeline/learner.ts'
import {
  cosineSimilarity,
  l2Normalize,
  OPENROUTER_BASE_URL,
  resolveEffectiveEmbeddingConfig,
} from '../server/embeddings/provider.ts'
import {
  buildClusterEmbeddingText,
  computeImpressionFatigue,
  computeSourceUcbBonus,
  getRankingModelState,
  recomputeAllClusterScores,
  resolveEmbeddingTextMode,
  runCrossEncoderBackgroundPass,
  scheduleRecomputeClusterScores,
} from '../server/pipeline/ranker.ts'
import {
  buildMultiInterestTasteProfile,
  clusterWeightedVectors,
  computeRecencyWeight,
  scoreMaxCentroidAffinity,
} from '../server/pipeline/tasteModel.ts'
import { sanitizeCleanHtml } from '../server/reader/extractor.ts'
import { buildOpmlXml, parseOpmlFeeds } from '../server/routes/opml.ts'
import { buildCuratedRssXml } from '../server/routes/syndication.ts'
import {
  assertSafeOutboundUrl,
  assertSafeOutboundUrlSync,
  createSessionToken,
  extractClientIp,
  getFeedToken,
  isPrivateOrReservedIp,
  verifySessionToken,
} from '../server/security.ts'

describe('Wirecut Core Pipeline & API', () => {
  it('canonicalizes tracking params, domains, and ArXiv PDF links', () => {
    expect(
      canonicalizeUrl(
        'http://www.simonwillison.net/2026/Nov/sqlite-wal/?utm_source=hn&ref=123/'
      )
    ).toBe('https://simonwillison.net/2026/Nov/sqlite-wal')

    expect(canonicalizeUrl('https://arxiv.org/pdf/2501.12345v2.pdf')).toBe(
      'https://arxiv.org/abs/2501.12345'
    )
  })

  it('parses RSS 2.0, Atom 1.0, and JSON Feed 1.1 cleanly', () => {
    const atom = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Systems Notes</title>
        <link href="https://example.org/"/>
        <entry>
          <title>Zero-Copy SQLite Page Cache</title>
          <link href="https://example.org/posts/sqlite-cache"/>
          <id>tag:example.org,2026:1</id>
          <updated>2026-11-26T12:00:00Z</updated>
          <summary>Deep dive into mmap and WAL concurrency.</summary>
        </entry>
      </feed>`

    const parsedAtom = parseFeedPayload(atom, 'https://example.org/atom.xml')
    expect(parsedAtom.feedTitle).toBe('Systems Notes')
    expect(parsedAtom.items).toHaveLength(1)
    expect(parsedAtom.items[0].url).toBe('https://example.org/posts/sqlite-cache')

    const jsonFeed = JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'JSON Tech Feed',
      home_page_url: 'https://json.example.com',
      items: [
        {
          id: 'item-1',
          url: 'https://json.example.com/llm-inference',
          title: 'Speculative Decoding in Production',
          summary: 'Reducing tail latency by 2.4x.',
        },
      ],
    })
    const parsedJson = parseFeedPayload(jsonFeed, 'https://json.example.com/feed.json')
    expect(parsedJson.items).toHaveLength(1)
    expect(parsedJson.items[0].title).toBe('Speculative Decoding in Production')
  })

  it('merges cross-posted stories into one cluster, ranks with BM25 + anti-interests, and runs trial auto-decay', async () => {
    const appDb = new AppDatabase(':memory:')
    expect(appDb.getProfile().uiPrefs.theme).toBe('dark')
    const sources = appDb.listSources()
    const hnSource = sources.find((s) => s.connectorType === 'hackernews')!
    const lobSource = sources.find((s) => s.connectorType === 'lobsters')!

    const noisyTrialSource = appDb.upsertSource({
      connectorType: 'rss',
      name: 'Noisy Trial Blog',
      urlOrQuery: 'https://noisy.example.com/rss',
      siteUrl: 'https://noisy.example.com',
      status: 'trial',
      trustScore: 0.32,
    })

    const nowIso = new Date().toISOString()

    // Same story posted on HN (with tracking param) and Lobsters
    ingestSourceItems(appDb, hnSource, [
      {
        externalId: 'hn-1001',
        url: 'https://blog.example.dev/sqlite-btree?utm_source=hackernews',
        title: 'Inside SQLite B-Tree Locking and Distributed Replication',
        snippet: 'Analyzing WAL frames and page-level concurrency in SQLite.',
        publishedAt: nowIso,
        commentsUrl: 'https://news.ycombinator.com/item?id=1001',
        scorePoints: 280,
        commentCount: 95,
      },
    ])

    ingestSourceItems(appDb, lobSource, [
      {
        externalId: 'lob-abc',
        url: 'https://blog.example.dev/sqlite-btree/',
        title: 'Inside SQLite B-Tree Locking and Distributed Replication',
        snippet: '',
        publishedAt: nowIso,
        commentsUrl: 'https://lobste.rs/s/abc',
        scorePoints: 52,
        commentCount: 18,
      },
    ])

    // Noise item hitting muted terms / anti-interests
    ingestSourceItems(appDb, noisyTrialSource, [
      {
        externalId: 'noise-1',
        url: 'https://noisy.example.com/memecoin-airdrop',
        title: 'Top 10 Memecoin Airdrop Price Prediction Listicle',
        snippet: 'Crypto price speculation and sponsored post.',
        publishedAt: nowIso,
      },
    ])

    await recomputeAllClusterScores(appDb)
    const ranked = appDb.queryClusters({ hideDownvoted: true, includeGated: true })

    expect(ranked).toHaveLength(2)
    // Cross-posted SQLite story must rank #1 with merged badges and summed points
    expect(ranked[0].representativeTitle).toContain('SQLite B-Tree')
    expect(ranked[0].sourceCount).toBe(2)
    expect(ranked[0].discussionPoints).toBe(332)
    expect(ranked[0].commentCount).toBe(113)
    expect(ranked[0].isGated).toBe(false)
    expect(ranked[1].isGated).toBe(true)
    expect(ranked[0].finalScore).toBeGreaterThan(ranked[1].finalScore + 30)

    // Downvoting the noisy item should auto-decay the low-trust trial source!
    appDb.recordClusterInteraction(ranked[1].id, { feedback: -1 })
    const updatedNoisySource = appDb.getSourceById(noisyTrialSource.id)!
    expect(updatedNoisySource.status).toBe('decayed')

    // Test Hono API & /feed.xml syndication
    const { app } = createServerApp(appDb)
    const briefingRes = await app.request('/api/briefing/generate', {
      method: 'POST',
    })
    expect(briefingRes.status).toBe(200)
    const briefingJson = (await briefingRes.json()) as {
      briefing: { clusters: unknown[] }
    }
    expect(briefingJson.briefing.clusters.length).toBeGreaterThanOrEqual(1)

    const rssRes = await app.request('http://localhost:3456/feed.xml')
    expect(rssRes.status).toBe(200)
    const rssText = await rssRes.text()
    expect(rssText).toContain('<rss version="2.0">')
    expect(rssText).toContain('Inside SQLite B-Tree Locking')
  }, 30000)

  it('enforces semantic gating, adapts per-topic threshold from history, and stages background items until flush', async () => {
    const appDb = new AppDatabase(':memory:')
    // Disable default topics and create only "Recursive Self Improvement"
    for (const t of appDb.listTopics()) {
      appDb.upsertTopic({ ...t, enabled: false })
    }
    const rsiTopic = appDb.upsertTopic({
      name: 'Recursive Self Improvement',
      description:
        'Autonomous AI self-improvement, self-play, automated algorithm discovery, and recursive capability amplification.',
      weight: 1.2,
      enabled: true,
    })

    const hnSource = appDb
      .listSources()
      .find((s) => s.connectorType === 'hackernews')!
    const nowIso = new Date().toISOString()

    ingestSourceItems(appDb, hnSource, [
      {
        externalId: 'rsi-good',
        url: 'https://research.example.org/alphaevolve',
        title:
          'AlphaEvolve: Coding agent for recursive self-improvement and algorithm discovery',
        snippet:
          'Autonomous evolutionary coding agents improving their own training kernels and algorithms.',
        publishedAt: nowIso,
        scorePoints: 180,
      },
      {
        externalId: 'rsi-false-pos',
        url: 'https://janlukas.example.blog/self-hosting',
        title: 'Running self-hosted Docker containers on a Raspberry Pi at home',
        snippet:
          'Setting up homelab DNS, reverse proxies, and self-hosting backups.',
        publishedAt: nowIso,
        scorePoints: 300,
      },
    ])

    // Ingest a staged story in the background
    ingestSourceItems(
      appDb,
      hnSource,
      [
        {
          externalId: 'rsi-staged',
          url: 'https://research.example.org/self-play-theorem-proving',
          title: 'Iterative self-play and recursive self-improvement in formal math',
          snippet: 'Neural provers bootstrapping harder theorems autonomously.',
          publishedAt: nowIso,
        },
      ],
      { staged: true }
    )

    await recomputeAllClusterScores(appDb)

    // Live query excludes both gated false-positive and staged background item
    const live = appDb.queryClusters({})
    expect(live.map((c) => c.representativeTitle)).toEqual([
      'AlphaEvolve: Coding agent for recursive self-improvement and algorithm discovery',
    ])
    expect(appDb.getStagedSummary().stagedClustersCount).toBe(1)

    // Downvoting a story tightens the topic's adaptive relevance threshold
    const beforeGate = appDb
      .listTopics()
      .find((t) => t.id === rsiTopic.id)!.adaptiveThreshold
    appDb.recordClusterInteraction(live[0].id, { feedback: -1 })
    const afterDownvoteGate = appDb
      .listTopics()
      .find((t) => t.id === rsiTopic.id)!.adaptiveThreshold
    expect(afterDownvoteGate).toBeGreaterThan(beforeGate)

    // Flushing staged content reveals the staged item in live queries
    appDb.flushStagedContent()
    expect(appDb.getStagedSummary().stagedClustersCount).toBe(0)
    const afterFlush = appDb.queryClusters({ hideDownvoted: true })
    expect(afterFlush.some((c) => c.representativeTitle.includes('Iterative self-play'))).toBe(
      true
    )

    // Probed domain cache prevents re-probing rejected/checked hosts
    appDb.recordProbedDomain('noisy-blog.example.com', 'no_feed')
    expect(appDb.getRecentlyProbedDomains(7).has('noisy-blog.example.com')).toBe(
      true
    )
  }, 30000)

  it('computes fuzzy title Jaccard similarity accurately', () => {
    const sim = titleJaccardSimilarity(
      'Show HN: Building a Fast Distributed SQLite Storage Engine in Rust',
      'Building a Fast Distributed SQLite Storage Engine in Rust'
    )
    expect(sim).toBeGreaterThan(0.85)
  })

  it('trains the online regularized learner (#1 + #2) strictly on explicit feedback and respects cold-start priors', () => {
    const cold = fitRegularizedLogisticModel([])
    expect(cold.weights).toEqual(PRIOR_WEIGHTS)
    expect(cold.positiveSamples).toBe(0)
    expect(cold.negativeSamples).toBe(0)

    const base = {
      semanticRelevance: 0.5,
      crossEncoderProb: 0.6,
      positiveTaste: 0,
      negativeTaste: 0,
      antiInterest: 0,
      sourceTrust: 0,
      freshness: 0,
      corroborationHeat: 0,
      novelty: 0,
    }

    // User consistently upvotes fresh, high-trust stories and downvotes stale, low-trust stories
    const samples = [
      ...Array.from({ length: 8 }, () => ({
        features: { ...base, freshness: 1.8, sourceTrust: 1.6 },
        label: 1 as const,
      })),
      ...Array.from({ length: 8 }, () => ({
        features: { ...base, freshness: -1.8, sourceTrust: -1.6 },
        label: 0 as const,
      })),
    ]

    const fitted = fitRegularizedLogisticModel(samples)
    expect(fitted.positiveSamples).toBe(8)
    expect(fitted.negativeSamples).toBe(8)
    expect(fitted.weights.freshness).toBeGreaterThan(PRIOR_WEIGHTS.freshness)
    expect(fitted.weights.sourceTrust).toBeGreaterThan(PRIOR_WEIGHTS.sourceTrust)
  })

  it('runs local ONNX Cross-Encoder (#4), caches pair scores, and strictly demotes subtle false positives', async () => {
    const appDb = new AppDatabase(':memory:')
    for (const t of appDb.listTopics()) {
      appDb.upsertTopic({ ...t, enabled: false })
    }
    appDb.upsertTopic({
      name: 'Recursive Self Improvement',
      description:
        'Autonomous AI research papers where agents iteratively improve their own code, training loops, or architectures.',
      weight: 1.5,
      enabled: true,
    })

    const hnSource = appDb
      .listSources()
      .find((s) => s.connectorType === 'hackernews')!
    const nowIso = new Date().toISOString()

    ingestSourceItems(appDb, hnSource, [
      {
        externalId: 'ce-paper',
        url: 'https://arxiv.org/abs/2611.99901',
        title:
          'Recursive Self-Improvement in Coding Agents via Iterative Kernel Optimization',
        snippet:
          'We present an autonomous AI system that iteratively rewrites its own training harness and improves benchmark accuracy.',
        publishedAt: nowIso,
      },
      {
        externalId: 'ce-subtle-noise',
        url: 'https://lifestyle.example.com/5am-habits',
        title: 'My 5am morning routine for personal self-improvement and journaling',
        snippet:
          'Waking up early, cold showers, and gratitude habits changed my daily productivity.',
        publishedAt: nowIso,
      },
    ])

    await recomputeAllClusterScores(appDb)
    const ceRes = await runCrossEncoderBackgroundPass(appDb, 20)
    expect(ceRes.scoredPairs).toBeGreaterThanOrEqual(1)

    const modelState = getRankingModelState(appDb)
    expect(modelState.crossEncoderCachedCount).toBeGreaterThanOrEqual(1)

    const live = appDb.queryClusters({})
    expect(
      live.some((c) => c.representativeTitle.includes('Iterative Kernel Optimization'))
    ).toBe(true)
    expect(
      live.some((c) => c.representativeTitle.includes('5am morning routine'))
    ).toBe(false)
  }, 60000)

  it('applies Stage 3 Diversity Reranking (MMR + topic interleaving + source fatigue) while keeping #1 on top', () => {
    const makeCluster = (
      id: string,
      topicId: string,
      sourceId: string,
      connectorType: 'arxiv' | 'hackernews' | 'rss',
      finalScore: number
    ) => ({
      id,
      canonicalUrl: `https://example.com/${id}`,
      representativeTitle: `Story ${id}`,
      author: null,
      snippet: '',
      summaryTakeaway: null,
      whyItMatters: null,
      primaryTopicId: topicId,
      primaryTopicName: topicId,
      semanticScore: 0.8,
      isGated: false,
      staged: false,
      tier1Score: finalScore,
      finalScore,
      sourceCount: 1,
      discussionPoints: 10,
      commentCount: 5,
      firstSeenAt: '2026-11-28T00:00:00Z',
      publishedAt: '2026-11-28T00:00:00Z',
      readAt: null,
      savedAt: null,
      feedback: 0 as const,
      sources: [
        {
          itemId: `item-${id}`,
          sourceId,
          sourceName: sourceId,
          connectorType,
          sourceStatus: 'active' as const,
          url: `https://example.com/${id}`,
          commentsUrl: null,
          scorePoints: 10,
          commentCount: 5,
        },
      ],
    })

    // 6 high-scoring Topic A stories (5 from same ArXiv source) + 3 strong Topic B stories
    const candidates = [
      makeCluster('a1', 'topic-a', 'blog-1', 'rss', 97),
      makeCluster('a2', 'topic-a', 'arxiv-1', 'arxiv', 95),
      makeCluster('a3', 'topic-a', 'arxiv-1', 'arxiv', 95),
      makeCluster('a4', 'topic-a', 'arxiv-1', 'arxiv', 95),
      makeCluster('a5', 'topic-a', 'arxiv-1', 'arxiv', 95),
      makeCluster('a6', 'topic-a', 'arxiv-1', 'arxiv', 95),
      makeCluster('b1', 'topic-b', 'hn-1', 'hackernews', 91),
      makeCluster('b2', 'topic-b', 'blog-2', 'rss', 90),
      makeCluster('b3', 'topic-b', 'hn-1', 'hackernews', 89),
    ]

    // Simulate tight EmbeddingGemma-style vectors where a2 & a3 are near-duplicates
    const vectors = new Map<string, Float32Array>([
      ['a1', new Float32Array([1, 0, 0, 0])],
      ['a2', new Float32Array([0.99, 0.14, 0, 0])],
      ['a3', new Float32Array([0.99, 0.14, 0, 0])],
      ['a4', new Float32Array([0.6, 0.8, 0, 0])],
      ['b1', new Float32Array([0, 0, 1, 0])],
      ['b2', new Float32Array([0, 0, 0, 1])],
    ])

    // 1. mode='off' & explorationMode='off' preserves raw finalScore order exactly
    const offRes = diversifyClusters(candidates, vectors, {
      limit: 6,
      mode: 'off',
      explorationMode: 'off',
    })
    expect(offRes.map((c) => c.id)).toEqual(['a1', 'a2', 'a3', 'a4', 'a5', 'a6'])

    // 2. mode='balanced' keeps #1 story at slot 0, interleaves topic-b into top 4, and breaks ArXiv streaks
    const balanced = diversifyClusters(candidates, vectors, {
      limit: 6,
      mode: 'balanced',
      explorationMode: 'off',
    })
    expect(balanced[0].id).toBe('a1')
    expect(balanced.slice(0, 4).some((c) => c.primaryTopicId === 'topic-b')).toBe(
      true
    )
    // Never 3 consecutive items from the same arxiv-1 source in the top 6
    let maxArxivStreak = 0
    let cur = 0
    for (const c of balanced) {
      if (c.sources[0].sourceId === 'arxiv-1') {
        cur += 1
        maxArxivStreak = Math.max(maxArxivStreak, cur)
      } else {
        cur = 0
      }
    }
    expect(maxArxivStreak).toBeLessThanOrEqual(2)
  })

  it('balances exploration and exploitation via Layer A UCB1 decay and Layer B relevance-gated exploration slots', () => {
    // 1. Layer A: UCB1 bonus rewards untested trial sources and decays cleanly as votes accumulate
    const bonusFresh = computeSourceUcbBonus(0, 25, 'trial', 'balanced')
    const bonusMid = computeSourceUcbBonus(4, 25, 'trial', 'balanced')
    const bonusVeteran = computeSourceUcbBonus(25, 25, 'trial', 'balanced')
    expect(bonusFresh).toBeGreaterThan(bonusMid)
    expect(bonusMid).toBeGreaterThan(bonusVeteran)
    expect(bonusFresh).toBeLessThanOrEqual(4.0)
    expect(computeSourceUcbBonus(0, 25, 'trial', 'off')).toBe(0)
    expect(computeSourceUcbBonus(0, 25, 'decayed', 'balanced')).toBe(0)
    expect(computeSourceUcbBonus(0, 25, 'pinned', 'balanced')).toBe(0)

    const makeStory = (
      id: string,
      sourceId: string,
      sourceStatus: 'active' | 'trial',
      finalScore: number
    ) => ({
      id,
      canonicalUrl: `https://example.com/${id}`,
      representativeTitle: `Story ${id}`,
      author: null,
      snippet: '',
      summaryTakeaway: null,
      whyItMatters: null,
      primaryTopicId: 'topic-a',
      primaryTopicName: 'Topic A',
      semanticScore: 0.82,
      isGated: false,
      staged: false,
      tier1Score: finalScore,
      finalScore,
      sourceCount: 1,
      discussionPoints: 10,
      commentCount: 2,
      firstSeenAt: '2026-11-28T00:00:00Z',
      publishedAt: '2026-11-28T00:00:00Z',
      readAt: null,
      savedAt: null,
      feedback: 0 as const,
      sources: [
        {
          itemId: `item-${id}`,
          sourceId,
          sourceName: sourceId,
          connectorType: 'rss' as const,
          sourceStatus,
          url: `https://example.com/${id}`,
          commentsUrl: null,
          scorePoints: 10,
          commentCount: 2,
        },
      ],
    })

    // 1b. Weight-norm-aware temperature keeps scores invariant when weights scale uniformly
    const sampleFeat = {
      semanticRelevance: 1.2,
      crossEncoderProb: 1.4,
      positiveTaste: 0.5,
      negativeTaste: 0,
      antiInterest: 0,
      sourceTrust: 0.6,
      freshness: 0.4,
      corroborationHeat: 0.2,
      novelty: 0.3,
    }
    const doubledWeights = Object.fromEntries(
      Object.entries(PRIOR_WEIGHTS).map(([k, v]) => [k, v * 2])
    ) as typeof PRIOR_WEIGHTS
    const scoreBase = scoreWithModel(sampleFeat, PRIOR_WEIGHTS, 0)
    const scoreDoubled = scoreWithModel(sampleFeat, doubledWeights, 0)
    expect(Math.abs(scoreBase - scoreDoubled)).toBeLessThan(0.05)

    // 1c. Spread-aware UCB1 scales proportionally with corpus scoreStd
    const ucbNarrow = computeSourceUcbBonus(0, 25, 'trial', 'balanced', 6)
    const ucbWide = computeSourceUcbBonus(0, 25, 'trial', 'balanced', 12)
    expect(ucbWide).toBeGreaterThan(ucbNarrow * 1.9)

    // 9 active stories + 1 above-median trial (88) + 1 below-median trial (55)
    // Sorted 11 scores: [96, 94, 92, 90, 89, 88, 72, 70, 65, 60, 55] -> exact pool median = 88
    const pool = [
      makeStory('act-1', 'src-a1', 'active', 96),
      makeStory('act-2', 'src-a2', 'active', 94),
      makeStory('act-3', 'src-a3', 'active', 92),
      makeStory('act-4', 'src-a4', 'active', 90),
      makeStory('act-5', 'src-a5', 'active', 89),
      makeStory('act-6', 'src-a6', 'active', 72),
      makeStory('act-7', 'src-a7', 'active', 70),
      makeStory('act-8', 'src-a8', 'active', 65),
      makeStory('act-9', 'src-a9', 'active', 60),
      makeStory('trial-good', 'src-trial-1', 'trial', 88), // >= pool median (88), below act-5 (89)
      makeStory('trial-weak', 'src-trial-2', 'trial', 55), // < pool median -> blocked
    ]
    const counts = new Map<string, number>([
      ['src-a1', 10],
      ['src-a2', 10],
      ['src-a3', 10],
      ['src-a4', 10],
      ['src-a5', 10],
      ['src-a6', 10],
      ['src-a7', 10],
      ['src-a8', 10],
      ['src-a9', 10],
      ['src-trial-1', 0],
      ['src-trial-2', 0],
    ])
    const vecs = new Map<string, Float32Array>()

    // 2. Balanced cadence: slots #1–#4 are pure exploit, slot #5 (index 4) surfaces trial-good
    const balanced = diversifyClusters(pool, vecs, {
      limit: 6,
      mode: 'balanced',
      explorationMode: 'balanced',
      sourceInteractionCounts: counts,
    })
    expect(balanced.slice(0, 4).map((c) => c.id)).toEqual([
      'act-1',
      'act-2',
      'act-3',
      'act-4',
    ])
    expect(balanced[4].id).toBe('trial-good')
    expect(balanced[4].isExplorationPick).toBe(true)

    // 2b. Scale invariance: shifting all scores down by 40 pts (cold-start range 15–56) gives identical behavior
    const shiftedPool = pool.map((c) => ({
      ...c,
      finalScore: Math.max(1, c.finalScore - 40),
    }))
    const balancedShifted = diversifyClusters(shiftedPool, vecs, {
      limit: 6,
      mode: 'balanced',
      explorationMode: 'balanced',
      sourceInteractionCounts: counts,
    })
    expect(balancedShifted[4].id).toBe('trial-good')
    expect(balancedShifted[4].isExplorationPick).toBe(true)

    // 3. Relevance guardrail: if only trial-weak exists (< pool median), slot #5 falls back to exploit (act-5)
    const guardrailPool = pool.filter((c) => c.id !== 'trial-good')
    const guarded = diversifyClusters(guardrailPool, vecs, {
      limit: 6,
      mode: 'balanced',
      explorationMode: 'balanced',
      sourceInteractionCounts: counts,
    })
    expect(guarded.some((c) => c.id === 'trial-weak')).toBe(false)
    expect(guarded[4].id).toBe('act-5')
    expect(guarded[4].isExplorationPick).toBeUndefined()

    // 4. explorationMode='off' disables exploration slots completely
    const offExplore = diversifyClusters(pool, vecs, {
      limit: 6,
      mode: 'balanced',
      explorationMode: 'off',
      sourceInteractionCounts: counts,
    })
    expect(offExplore.some((c) => c.isExplorationPick)).toBe(false)
    expect(offExplore[4].id).toBe('act-5')
    expect(offExplore[4].isExplorationPick).toBeUndefined()
  })

  it('builds recency-weighted, model-agnostic multi-interest taste centroids and persists feedback_at', () => {
    const nowMs = Date.parse('2026-11-28T12:00:00Z')
    const oneHourAgo = new Date(nowMs - 3600 * 1000).toISOString()
    const fortyFiveDaysAgo = new Date(nowMs - 45 * 86400 * 1000).toISOString()

    // 1. Unified 14-day half-life recency decay with 0.15 floor
    const wRecent = computeRecencyWeight(oneHourAgo, nowMs)
    const wOld = computeRecencyWeight(fortyFiveDaysAgo, nowMs)
    expect(wRecent).toBeGreaterThan(0.99)
    expect(wOld).toBeGreaterThan(0.15)
    expect(wOld).toBeLessThan(0.28)

    // Within one topic, a recent upvote pulls the weighted centroid cleanly toward recent taste
    const drifted = buildMultiInterestTasteProfile(
      [
        {
          topicId: 'topic-a',
          vector: new Float32Array([1, 0, 0, 0]),
          timestampIso: fortyFiveDaysAgo,
          polarity: 1,
        },
        {
          topicId: 'topic-a',
          vector: new Float32Array([0, 1, 0, 0]),
          timestampIso: oneHourAgo,
          polarity: 1,
        },
      ],
      nowMs
    )
    expect(drifted.positiveCentroids).toHaveLength(1)
    expect(
      cosineSimilarity(drifted.positiveCentroids[0], new Float32Array([0, 1, 0, 0]))
    ).toBeGreaterThan(0.92)

    // 2. Multi-interest separation (anti-blur across topics)
    const multiTopic = buildMultiInterestTasteProfile(
      [
        {
          topicId: 'topic-systems',
          vector: new Float32Array([1, 0, 0, 0]),
          timestampIso: oneHourAgo,
          polarity: 1,
        },
        {
          topicId: 'topic-rsi',
          vector: new Float32Array([0, 1, 0, 0]),
          timestampIso: oneHourAgo,
          polarity: 1,
        },
      ],
      nowMs
    )
    expect(multiTopic.clusterCount).toBe(2)
    expect(
      scoreMaxCentroidAffinity(
        new Float32Array([1, 0, 0, 0]),
        multiTopic.positiveCentroids
      )
    ).toBeGreaterThan(0.99)
    expect(
      scoreMaxCentroidAffinity(
        new Float32Array([0, 1, 0, 0]),
        multiTopic.positiveWeighted
      )
    ).toBeGreaterThan(0.99)

    // 2b. Cross-topic taste pivot: an abandoned topic (45d old) fades below an active topic (1h old)
    const pivoted = buildMultiInterestTasteProfile(
      [
        {
          topicId: 'topic-abandoned',
          vector: new Float32Array([1, 0, 0, 0]),
          timestampIso: fortyFiveDaysAgo,
          polarity: 1,
        },
        {
          topicId: 'topic-active',
          vector: new Float32Array([0, 1, 0, 0]),
          timestampIso: oneHourAgo,
          polarity: 1,
        },
      ],
      nowMs
    )
    const abandonedAffinity = scoreMaxCentroidAffinity(
      new Float32Array([1, 0, 0, 0]),
      pivoted.positiveWeighted
    )
    const activeAffinity = scoreMaxCentroidAffinity(
      new Float32Array([0, 1, 0, 0]),
      pivoted.positiveWeighted
    )
    expect(activeAffinity).toBeGreaterThan(0.95)
    expect(abandonedAffinity).toBeLessThan(0.3)

    // 3. Model-agnostic intra-topic clustering: works on tight-cone vectors (EmbeddingGemma-style)
    // Two distinct sub-themes sharing a large common baseline component (cos ~0.72 between themes)
    const tightSubA1 = l2Normalize(new Float32Array([0.85, 0.52, 0.0, 0.0]))
    const tightSubA2 = l2Normalize(new Float32Array([0.84, 0.54, 0.02, 0.0]))
    const tightSubB1 = l2Normalize(new Float32Array([0.85, 0.0, 0.52, 0.0]))
    const tightSubB2 = l2Normalize(new Float32Array([0.84, 0.02, 0.54, 0.0]))
    const splitTight = clusterWeightedVectors([
      { vector: tightSubA1, weight: 1 },
      { vector: tightSubA2, weight: 1 },
      { vector: tightSubB1, weight: 1 },
      { vector: tightSubB2, weight: 1 },
    ])
    expect(splitTight).toHaveLength(2)

    // Cohesive single-theme cluster stays unified as 1 centroid
    const cohesive = clusterWeightedVectors([
      { vector: l2Normalize(new Float32Array([0.9, 0.42, 0.05, 0.0])), weight: 1 },
      { vector: l2Normalize(new Float32Array([0.89, 0.44, 0.04, 0.0])), weight: 1 },
      { vector: l2Normalize(new Float32Array([0.91, 0.41, 0.03, 0.0])), weight: 1 },
      { vector: l2Normalize(new Float32Array([0.88, 0.46, 0.05, 0.0])), weight: 1 },
    ])
    expect(cohesive).toHaveLength(1)

    // 4. feedback_at persistence on recordClusterInteraction
    const appDb = new AppDatabase(':memory:')
    const src = appDb.listSources()[0]
    ingestSourceItems(appDb, src, [
      {
        externalId: 'fb-ts-1',
        url: 'https://example.com/fb-ts-1',
        title: 'Testing feedback_at timestamp persistence',
        snippet: 'Verifying explicit vote timestamps.',
        publishedAt: '2026-11-20T00:00:00Z',
      },
    ])
    const cluster = appDb.queryClusters({ includeGated: true })[0]
    appDb.recordClusterInteraction(cluster.id, { feedback: 1 })
    const row = appDb.db
      .prepare('SELECT feedback, feedback_at FROM clusters WHERE id = ?')
      .get(cluster.id) as { feedback: number; feedback_at: string | null }
    expect(row.feedback).toBe(1)
    expect(typeof row.feedback_at).toBe('string')
    expect(row.feedback_at!.length).toBeGreaterThan(10)

    const entries = appDb.getPositiveFeedbackEntries(10)
    expect(entries.some((e) => e.id === cluster.id && e.interactionAt === row.feedback_at)).toBe(
      true
    )
  })

  it('applies spread-aware impression fatigue with cooldown, defaults exploration to low, and enriches embeddings with reader excerpts', () => {
    // 1. Score-spread-aware impression fatigue curve
    expect(computeImpressionFatigue(0, 10)).toBe(0)
    expect(computeImpressionFatigue(1, 10)).toBe(0)
    const f2 = computeImpressionFatigue(2, 10)
    const f4 = computeImpressionFatigue(4, 10)
    const f99 = computeImpressionFatigue(99, 10)
    expect(f2).toBeGreaterThan(0)
    expect(f4).toBeGreaterThan(f2)
    expect(f99).toBeLessThanOrEqual(12.5) // capped at 1.25 * scoreStd

    // 2. Default explorationMode is 'low' + recordImpressions cooldown & read/voted exclusion
    const appDb = new AppDatabase(':memory:')
    expect(appDb.getProfile().uiPrefs.explorationMode).toBe('low')

    const src = appDb.listSources()[0]
    ingestSourceItems(appDb, src, [
      {
        externalId: 'imp-1',
        url: 'https://example.com/imp-1',
        title: 'Unread story for impression fatigue',
        snippet: 'Testing impression tracking.',
        publishedAt: '2026-11-28T00:00:00Z',
      },
      {
        externalId: 'imp-read',
        url: 'https://example.com/imp-read',
        title: 'Already read story',
        snippet: 'Should never receive impression fatigue.',
        publishedAt: '2026-11-28T00:00:00Z',
      },
    ])
    const all = appDb.queryClusters({ includeGated: true })
    const unread = all.find((c) => c.representativeTitle.includes('Unread story'))!
    const read = all.find((c) => c.representativeTitle.includes('Already read'))!
    appDb.recordClusterInteraction(read.id, { markRead: true })

    // First impression increments unread only; read is ignored
    const r1 = appDb.recordImpressions([unread.id, read.id], 10)
    expect(r1).toEqual({ incremented: 1, fatigued: 0 })

    // Immediate repeat within 10-min cooldown is ignored
    const r2 = appDb.recordImpressions([unread.id], 10)
    expect(r2).toEqual({ incremented: 0, fatigued: 0 })

    // With 0-min cooldown (simulating next session), increments to 2 and triggers fatigue
    const r3 = appDb.recordImpressions([unread.id], 0)
    expect(r3).toEqual({ incremented: 1, fatigued: 1 })

    // 3. User-selectable embedding text strategy (concise default, rich opt-in) & CheaperInference routing
    expect(resolveEmbeddingTextMode()).toBe('concise')
    expect(resolveEmbeddingTextMode('concise')).toBe('concise')
    expect(resolveEmbeddingTextMode('rich')).toBe('rich')

    const effCloud = resolveEffectiveEmbeddingConfig({
      provider: 'openai',
      model: 'openai/text-embedding-3-small',
      apiKey: 'sk-or-test-key',
    })
    expect(effCloud.provider).toBe('openrouter')
    expect(effCloud.baseUrl).toBe(OPENROUTER_BASE_URL)

    const richHtml =
      '<article><p>An in-depth analysis of distributed SQLite consensus, write-ahead logs, and Raft replication latency across multi-region clusters with deterministic simulation testing.</p></article>'
    const goodSnippet =
      'Concise technical overview of distributed SQLite WAL replication and Raft consensus.'

    // Local concise mode preserves a good snippet (no HTML dilution)
    const localWithSnippet = buildClusterEmbeddingText(
      'Scaling SQLite',
      goodSnippet,
      { mode: 'concise', articleExcerpt: 'Longer prose...', cleanHtml: richHtml }
    )
    expect(localWithSnippet).toBe(`Scaling SQLite. ${goodSnippet}`)

    // Local concise mode falls back to clean excerpt when snippet is terse (<40c)
    const localTerse = buildClusterEmbeddingText('Thoughts on Scaling', '', {
      mode: 'concise',
      articleExcerpt:
        'Distributed SQLite consensus and write-ahead log replication benchmarks.',
      cleanHtml: richHtml,
    })
    expect(localTerse).toContain('Distributed SQLite consensus')

    // Cloud API rich mode uses stripped HTML lead
    const apiRich = buildClusterEmbeddingText('Thoughts on Scaling', 'Read more.', {
      mode: 'rich',
      articleExcerpt: 'Short excerpt.',
      cleanHtml: richHtml,
    })
    expect(apiRich).toContain('deterministic simulation testing')
    expect(apiRich).not.toContain('<article>')

    // Fallback UI boilerplate is NEVER embedded in either mode
    const fallbackBlocked = buildClusterEmbeddingText('Tweet Thread', '', {
      mode: 'rich',
      articleExcerpt: 'Open in the clean reader to inspect full article text.',
      cleanHtml: '<p>Open in the clean reader to inspect full article text.</p>',
      extractionFallback: true,
    })
    expect(fallbackBlocked).toBe('Tweet Thread')
  })

  it('blocks private/loopback/metadata URLs and unsafe schemes in SSRF guard and strips XSS vectors', async () => {
    const blockedUrls = [
      'http://127.0.0.1:3456/api/bootstrap',
      'http://localhost:3456/',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/admin',
      'http://172.16.0.5/internal',
      'http://192.168.1.1/',
      'http://[::1]:3456/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'file:///etc/passwd',
      'javascript:alert(1)',
    ]

    for (const u of blockedUrls) {
      expect(() => assertSafeOutboundUrlSync(u)).toThrow()
      await expect(assertSafeOutboundUrl(u, { skipDnsLookup: true })).rejects.toThrow()
    }

    expect(isPrivateOrReservedIp('::ffff:127.0.0.1')).toBe(true)
    expect(isPrivateOrReservedIp('fe80::1')).toBe(true)
    expect(isPrivateOrReservedIp('192.0.0.1')).toBe(true)
    expect(isPrivateOrReservedIp('192.0.2.1')).toBe(true)
    expect(isPrivateOrReservedIp('192.0.78.24')).toBe(false)
    expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false)

    const allowed = await assertSafeOutboundUrl('https://simonwillison.net/atom/everything/', {
      skipDnsLookup: true,
    })
    expect(allowed.hostname).toBe('simonwillison.net')

    const dirty =
      '<p><a href="javascript:alert(1)">Click</a> <a href="//evil.example/x">Proto</a> <img src="data:image/svg+xml,<svg onload=alert(1)>" /> <a href="https://example.org/ok">Safe</a></p><script>evil()</script>'
    const clean = sanitizeCleanHtml(dirty)
    expect(clean).not.toContain('javascript:')
    expect(clean).not.toContain('data:image')
    expect(clean).not.toContain('<script')
    expect(clean).not.toContain('//evil.example')
    expect(clean).toContain('https://example.org/ok')
  })

  it('enforces optional SIGNALFEED_PASSWORD HMAC cookie auth on /api/* and token auth on /feed.xml', async () => {
    const prevPassword = process.env.SIGNALFEED_PASSWORD
    try {
      process.env.SIGNALFEED_PASSWORD = 'super-secret-passphrase'

      const token = createSessionToken()
      expect(verifySessionToken(token)).toBe(true)
      expect(verifySessionToken(`${token}tampered`)).toBe(false)
      expect(verifySessionToken('100.deadbeef')).toBe(false)

      const appDb = new AppDatabase(':memory:')
      const { app } = createServerApp(appDb)

      // Unauthenticated requests to /api/bootstrap and /feed.xml are rejected with 401
      const unauthBootstrap = await app.request('/api/bootstrap')
      expect(unauthBootstrap.status).toBe(401)

      const unauthFeed = await app.request('/feed.xml')
      expect(unauthFeed.status).toBe(401)

      // Wrong password returns 401
      const badLogin = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong-password' }),
      })
      expect(badLogin.status).toBe(401)

      // Valid password sets HttpOnly sf_session cookie
      const goodLogin = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'super-secret-passphrase' }),
      })
      expect(goodLogin.status).toBe(200)
      const setCookie = goodLogin.headers.get('set-cookie') || ''
      expect(setCookie).toContain('sf_session=')
      expect(setCookie).toContain('HttpOnly')
      const cookiePair = setCookie.split(';')[0]

      // Authenticated bootstrap succeeds with cookie
      const authedBootstrap = await app.request('/api/bootstrap', {
        headers: { Cookie: cookiePair },
      })
      expect(authedBootstrap.status).toBe(200)

      // /feed.xml succeeds with ?token=<feedToken>
      const feedToken = getFeedToken()
      const authedFeed = await app.request(`/feed.xml?token=${feedToken}`)
      expect(authedFeed.status).toBe(200)
    } finally {
      if (prevPassword === undefined) {
        delete process.env.SIGNALFEED_PASSWORD
      } else {
        process.env.SIGNALFEED_PASSWORD = prevPassword
      }
    }
  })

  it('round-trips OPML 2.0 export/import and skips duplicates and unsafe SSRF URLs', async () => {
    const appDb = new AppDatabase(':memory:')
    const topics = appDb.listTopics()
    const firstTopic = topics[0]

    appDb.upsertSource({
      connectorType: 'rss',
      name: 'Simon Willison',
      urlOrQuery: 'https://simonwillison.net/atom/everything/',
      siteUrl: 'https://simonwillison.net',
      topicId: firstTopic?.id ?? null,
      status: 'active',
    })

    const exportedXml = buildOpmlXml(appDb.listSources(), topics)
    expect(exportedXml).toContain('<opml version="2.0">')
    expect(exportedXml).toContain('https://simonwillison.net/atom/everything/')

    const parsed = parseOpmlFeeds(exportedXml)
    const found = parsed.find(
      (f) => f.xmlUrl === 'https://simonwillison.net/atom/everything/'
    )
    expect(found).toBeDefined()
    expect(found?.title).toBe('Simon Willison')
    if (firstTopic) {
      expect(found?.folder).toBe(firstTopic.name)
    }

    const { app } = createServerApp(appDb)
    const getRes = await app.request('/api/sources/opml')
    expect(getRes.status).toBe(200)
    expect(await getRes.text()).toContain('<opml version="2.0">')

    const importXml = `<?xml version="1.0" encoding="UTF-8"?>
      <opml version="2.0">
        <body>
          <outline text="${firstTopic?.name ?? 'Tech'}" title="${firstTopic?.name ?? 'Tech'}">
            <outline type="rss" text="Simon Willison" xmlUrl="https://simonwillison.net/atom/everything/" htmlUrl="https://simonwillison.net"/>
            <outline type="rss" text="Fresh Engineering Notes" xmlUrl="https://fresh-engineering-blog.example.org/rss.xml" htmlUrl="https://fresh-engineering-blog.example.org"/>
            <outline type="rss" text="Internal Metadata" xmlUrl="http://169.254.169.254/latest/meta-data/"/>
          </outline>
        </body>
      </opml>`

    const postRes = await app.request('/api/sources/opml', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ opmlXml: importXml }),
    })
    expect(postRes.status).toBe(200)
    const body = (await postRes.json()) as {
      imported: number
      skipped: number
      invalid: number
    }
    expect(body.imported).toBe(1)
    expect(body.skipped).toBe(1)
    expect(body.invalid).toBe(1)
  })

  it('exposes unauthenticated /healthz, attaches security headers, returns clean Zod 400s, and rate-limits login brute force', async () => {
    const prevPassword = process.env.SIGNALFEED_PASSWORD
    try {
      process.env.SIGNALFEED_PASSWORD = 'rate-limit-test-secret'
      const appDb = new AppDatabase(':memory:')
      const { app } = createServerApp(appDb)

      // /healthz stays accessible even when SIGNALFEED_PASSWORD is set
      const healthRes = await app.request('/healthz')
      expect(healthRes.status).toBe(200)
      const healthBody = (await healthRes.json()) as { status: string }
      expect(healthBody.status).toBe('ok')
      expect(healthRes.headers.get('x-content-type-options')).toBe('nosniff')
      expect(healthRes.headers.get('x-frame-options')).toBe('DENY')
      expect(healthRes.headers.get('referrer-policy')).toBe('no-referrer')

      // Invalid Zod payload returns clean 400 JSON instead of 500
      const badBodyRes = await app.request('/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.99',
        },
        body: JSON.stringify({}),
      })
      expect(badBodyRes.status).toBe(400)
      const badBodyJson = (await badBodyRes.json()) as { error: string }
      expect(badBodyJson.error).toContain('Invalid request')

      // 5 consecutive failed login attempts trigger 429 + Retry-After on the 6th
      for (let i = 0; i < 5; i++) {
        const failRes = await app.request('/api/auth/login', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': '203.0.113.10',
          },
          body: JSON.stringify({ password: `wrong-${i}` }),
        })
        expect(failRes.status).toBe(401)
      }

      const throttledRes = await app.request('/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.10',
        },
        body: JSON.stringify({ password: 'rate-limit-test-secret' }),
      })
      expect(throttledRes.status).toBe(429)
      expect(Number(throttledRes.headers.get('retry-after'))).toBeGreaterThan(0)
    } finally {
      if (prevPassword === undefined) {
        delete process.env.SIGNALFEED_PASSWORD
      } else {
        process.env.SIGNALFEED_PASSWORD = prevPassword
      }
    }
  })

  it('coalesces concurrent ranker recomputes, exposes embeddingStatus, and keeps theme/interact non-blocking', async () => {
    const appDb = new AppDatabase(':memory:')
    const { app } = createServerApp(appDb)

    // Coalescing concurrent calls resolves cleanly without overlapping errors
    const [r1, r2, r3] = await Promise.all([
      scheduleRecomputeClusterScores(appDb),
      scheduleRecomputeClusterScores(appDb),
      scheduleRecomputeClusterScores(appDb),
    ])
    expect(r1).toBe(0)
    expect(r2).toBe(0)
    expect(r3).toBe(0)

    const bootRes = await app.request('/api/bootstrap')
    expect(bootRes.status).toBe(200)
    const bootJson = (await bootRes.json()) as {
      embeddingStatus?: { state: string }
    }
    expect(['idle', 'loading', 'ready']).toContain(bootJson.embeddingStatus?.state)

    const hbRes = await app.request('/api/heartbeat', { method: 'POST' })
    expect(hbRes.status).toBe(200)
    const hbJson = (await hbRes.json()) as {
      embeddingStatus?: { state: string }
    }
    expect(['idle', 'loading', 'ready']).toContain(hbJson.embeddingStatus?.state)

    // Visual-only theme toggle persists cleanly
    const themeRes = await app.request('/api/profile', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        uiPrefs: { ...appDb.getProfile().uiPrefs, theme: 'light' },
      }),
    })
    expect(themeRes.status).toBe(200)
    expect(appDb.getProfile().uiPrefs.theme).toBe('light')
  })

  it('guards against malformed cookies, invalid JSON, SSRF on POST /api/sources, out-of-range HTML entities, and RSS array links', async () => {
    const { parseCookieHeader } = await import('../server/security.ts')
    const { stripHtmlToSnippet } = await import('../server/connectors/types.ts')

    // Malformed percent encoding in Cookie header must not throw URIError
    const parsedCookies = parseCookieHeader('bad=%E0%A4%A; sf_session=abc')
    expect(parsedCookies.bad).toBe('%E0%A4%A')
    expect(parsedCookies.sf_session).toBe('abc')

    // Out-of-range numeric HTML entities must not throw RangeError
    expect(stripHtmlToSnippet('Hello &#99999999; &#x110000; &#65;')).toBe(
      'Hello &#99999999; &#x110000; A'
    )

    // RSS 2.0 items with multiple <link> nodes (parsed as array) must still extract the link
    const multiLinkRss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
        <channel>
          <title>Multi Link Blog</title>
          <link>https://multi.example.org/</link>
          <item>
            <title>Handling Array Links in RSS</title>
            <link>https://multi.example.org/posts/array-links</link>
            <link href="https://multi.example.org/posts/array-links"/>
            <description>Clean RSS description.</description>
          </item>
        </channel>
      </rss>`
    const rssParsed = parseFeedPayload(multiLinkRss, 'https://multi.example.org/rss.xml')
    expect(rssParsed.items).toHaveLength(1)
    expect(rssParsed.items[0].url).toBe('https://multi.example.org/posts/array-links')

    // Canonicalization strips Twitter 's' tracking param
    expect(canonicalizeUrl('https://example.org/post?s=20&utm_medium=social')).toBe(
      'https://example.org/post'
    )

    const appDb = new AppDatabase(':memory:')
    const { app } = createServerApp(appDb)

    // Malformed JSON returns 400 instead of 500
    const badJsonRes = await app.request('/api/profile', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json',
    })
    expect(badJsonRes.status).toBe(400)

    // POST /api/sources blocks private/internal SSRF URLs for RSS
    const ssrfSourceRes = await app.request('/api/sources', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        connectorType: 'rss',
        name: 'Internal Metadata',
        urlOrQuery: 'http://169.254.169.254/latest/meta-data/',
      }),
    })
    expect(ssrfSourceRes.status).toBe(400)

    // GET /api/stream handles NaN/negative limit safely
    const streamRes = await app.request('/api/stream?limit=abc&offset=-5')
    expect(streamRes.status).toBe(200)
  })

  it('reverses feedback/save stats cleanly on toggle and cleans up orphaned clusters when deleting a source', () => {
    const appDb = new AppDatabase(':memory:')
    const src = appDb.upsertSource({
      connectorType: 'rss',
      name: 'Temp Blog',
      urlOrQuery: 'https://temp-blog.example.org/rss.xml',
      siteUrl: 'https://temp-blog.example.org',
      status: 'active',
      trustScore: 0.7,
    })

    ingestSourceItems(appDb, src, [
      {
        externalId: 'tmp-1',
        url: 'https://temp-blog.example.org/post-1',
        title: 'Reversible Feedback Signal Test',
        snippet: 'Testing upvote/save toggle symmetry.',
        publishedAt: new Date().toISOString(),
      },
    ])

    const cluster = appDb.queryClusters({ includeGated: true })[0]
    expect(cluster).toBeDefined()

    // Toggle upvote on then off -> stats.upvotes and trustScore return to baseline
    appDb.recordClusterInteraction(cluster.id, { feedback: 1 })
    const afterUp = appDb.getSourceById(src.id)!
    expect(afterUp.stats.upvotes).toBe(1)
    expect(afterUp.trustScore).toBeCloseTo(0.78, 3)

    appDb.recordClusterInteraction(cluster.id, { feedback: 0 })
    const afterUndo = appDb.getSourceById(src.id)!
    expect(afterUndo.stats.upvotes).toBe(0)
    expect(afterUndo.trustScore).toBeCloseTo(0.7, 3)

    // Toggle save on then off -> stats.saves returns to 0
    appDb.recordClusterInteraction(cluster.id, { toggleSaved: true })
    expect(appDb.getSourceById(src.id)!.stats.saves).toBe(1)
    appDb.recordClusterInteraction(cluster.id, { toggleSaved: true })
    expect(appDb.getSourceById(src.id)!.stats.saves).toBe(0)

    // Punctuation-only search must not bypass is_gated = 0
    appDb.db.prepare('UPDATE clusters SET is_gated = 1 WHERE id = ?').run(cluster.id)
    expect(appDb.queryClusters({ searchQuery: '???' })).toHaveLength(0)

    // Deleting the sole source removes orphaned cluster + FTS row cleanly
    appDb.deleteSource(src.id)
    const remainingCluster = appDb.db
      .prepare('SELECT COUNT(*) as c FROM clusters WHERE id = ?')
      .get(cluster.id) as { c: number }
    const remainingFts = appDb.db
      .prepare('SELECT COUNT(*) as c FROM clusters_fts WHERE cluster_id = ?')
      .get(cluster.id) as { c: number }
    expect(remainingCluster.c).toBe(0)
    expect(remainingFts.c).toBe(0)
  })

  it('completes onboarding cleanly via POST /api/onboarding/complete with topics and anti-interests', async () => {
    const appDb = new AppDatabase(':memory:')
    const { app, syncEngine } = createServerApp(appDb)
    // Prevent live outbound network sync during offline unit test while exercising the full route
    appDb.syncInProgress = true

    try {
      const existingTopics = appDb.listTopics()
      const res = await app.request('/api/onboarding/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          antiInterestsText: 'Celebrity gossip, sponsored listicles, crypto price predictions',
          topics: [
            ...existingTopics.map((t) => ({
              id: t.id,
              name: t.name,
              description: t.description,
              weight: t.weight,
              enabled: t.enabled,
            })),
            {
              name: 'Compiler Engineering',
              description: 'LLVM optimization passes, JIT compilers, and WebAssembly codegen.',
              weight: 1.4,
              enabled: true,
            },
          ],
        }),
      })

      expect(res.status).toBe(200)
      const json = (await res.json()) as {
        profile: { onboardingCompleted: boolean; antiInterestsText: string }
        topics: Array<{ name: string }>
        sources: unknown[]
      }
      expect(json.profile.onboardingCompleted).toBe(true)
      expect(json.profile.antiInterestsText).toContain('Celebrity gossip')
      expect(json.topics.some((t) => t.name === 'Compiler Engineering')).toBe(true)
      expect(json.sources.length).toBeGreaterThan(0)
    } finally {
      syncEngine.stop()
    }
  }, 30000)

  it('strips unchecked starter topics/sources on onboarding, avoids substring tag leaks, deduplicates topics, and immediately applies topic delete/pause', async () => {
    const appDb = new AppDatabase(':memory:')
    const { app, syncEngine } = createServerApp(appDb)

    // Pre-onboarding boot loop MUST NOT trigger a sync of default starter feeds
    syncEngine.startBackgroundLoop()
    expect(appDb.syncInProgress).toBe(false)
    syncEngine.stop()

    // Lock syncInProgress during the HTTP test so it stays offline and deterministic
    appDb.syncInProgress = true
    try {
      const starters = appDb.listTopics()
      expect(starters.length).toBeGreaterThan(1)

      // Uncheck EVERY starter topic and submit a custom topic containing "ai" ("Oil Painting") duplicated 3x
      const res = await app.request('/api/onboarding/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          antiInterestsText: 'Clickbait',
          topics: [
            ...starters.map((t) => ({
              id: t.id,
              name: t.name,
              description: t.description,
              enabled: false,
            })),
            { name: 'Oil Painting', description: 'Landscape painting and pigment mixing', enabled: true },
            { name: 'oil painting', description: 'Duplicate entry test', enabled: true },
            { name: '  Oil Painting  ', description: 'Whitespace duplicate test', enabled: true },
          ],
        }),
      })

      expect(res.status).toBe(200)
      const json = (await res.json()) as {
        topics: Array<{ id: string; name: string; enabled: boolean }>
        sources: Array<{ id: string; name: string; urlOrQuery: string; topicId: string | null }>
      }

      // Only the 1 deduplicated custom topic exists; unchecked starter topics are gone
      expect(json.topics).toHaveLength(1)
      expect(json.topics[0].name).toBe('Oil Painting')

      // "Oil Painting" must NOT falsely match "ai" tags in CLEAN_SOURCE_CATALOG (e.g., Simon Willison / HN Frontpage)
      expect(json.sources.some((s) => s.urlOrQuery === 'top')).toBe(false)
      expect(json.sources.some((s) => s.name.includes('Simon Willison'))).toBe(false)
      expect(json.sources.every((s) => s.topicId === json.topics[0].id)).toBe(true)

      const topicId = json.topics[0].id
      const ownedSource = json.sources[0]
      expect(ownedSource).toBeDefined()

      // Upserting the same topic name again (different case) must NOT create a duplicate OR overwrite casing
      appDb.upsertTopic({ name: 'OIL PAINTING', description: 'Updated desc', enabled: true })
      expect(appDb.listTopics()).toHaveLength(1)
      expect(appDb.listTopics()[0].name).toBe('Oil Painting')

      // Ingest a story under that topic and verify it appears in the stream
      ingestSourceItems(appDb, appDb.getSourceById(ownedSource.id)!, [
        {
          externalId: 'paint-1',
          url: 'https://art.example.org/oil-glazing',
          title: 'Traditional Oil Painting Glazing Techniques',
          snippet: 'Layering transparent pigments on linen canvas.',
          publishedAt: new Date().toISOString(),
        },
      ])
      expect(appDb.queryClusters({})).toHaveLength(1)

      // Downvote followed by Undo must immediately restore preserved tier1_score & visibility
      const story = appDb.queryClusters({})[0]
      appDb.db.prepare('UPDATE clusters SET tier1_score = 62, final_score = 62 WHERE id = ?').run(story.id)
      const downvoted = appDb.recordClusterInteraction(story.id, { feedback: -1 })
      expect(downvoted?.finalScore).toBe(0)
      const undone = appDb.recordClusterInteraction(story.id, { feedback: 0 })
      expect(undone?.feedback).toBe(0)
      expect(undone?.finalScore).toBe(62)
      expect(appDb.queryClusters({}).some((c) => c.id === story.id)).toBe(true)

      // Pausing the topic immediately hides its stories and pauses its unpinned sources
      appDb.upsertTopic({ id: topicId, name: 'Oil Painting', description: 'Updated desc', enabled: false })
      expect(appDb.queryClusters({})).toHaveLength(0)
      expect(appDb.getFetchableSources().some((s) => s.id === ownedSource.id)).toBe(false)

      // Re-enabling and then deleting the topic via DELETE /api/topics/:id immediately removes topic, owned unengaged source, and orphaned story
      appDb.upsertTopic({ id: topicId, name: 'Oil Painting', description: 'Updated desc', enabled: true })
      appDb.db.prepare('UPDATE clusters SET is_gated = 0').run()
      const delRes = await app.request(`/api/topics/${topicId}`, { method: 'DELETE' })
      expect(delRes.status).toBe(200)
      const delJson = (await delRes.json()) as { topics: unknown[]; sources: unknown[] }
      expect(delJson.topics).toHaveLength(0)
      expect(delJson.sources).toHaveLength(0)
      expect(appDb.queryClusters({ includeGated: true })).toHaveLength(0)
    } finally {
      syncEngine.stop()
    }
  })

  it('compiles narrow topics into domain-expanded facets, synthesizes domain-agnostic HN/ArXiv sources, and blocks broad firehoses', async () => {
    const { compileTopicIntent } = await import('../server/pipeline/topicCompiler.ts')
    const now = new Date().toISOString()

    // 1. AI & LLM Research with "Generalization, RSI" resolves to Deep/Primary lens with domain-agnostic ArXiv + HN sources
    const aiCompiled = compileTopicIntent({
      id: 'topic-ai-research',
      name: 'AI & LLM Research',
      description: 'Generalization, RSI',
      keywords: ['Generalization', 'RSI'],
      weight: 1.2,
      adaptiveThreshold: 0.34,
      color: null,
      lens: 'auto',
      enabled: true,
      createdAt: now,
    })

    expect(aiCompiled.domain).toBe('ai_ml')
    expect(aiCompiled.intent).toBe('research')
    expect(aiCompiled.effectiveLens).toBe('researcher')
    expect(aiCompiled.hasNarrowFocus).toBe(true)
    expect(aiCompiled.facets.map((f) => f.canonical)).toContain('Generalization')
    expect(aiCompiled.facets.map((f) => f.canonical)).toContain(
      'recursive self-improvement'
    )
    expect(aiCompiled.expandedTopicText.toLowerCase()).toContain(
      'recursive self-improvement'
    )
    // Domain-agnostic synthesis: no hardcoded AI-only OpenReview/HF/newsletter crutches
    expect(
      aiCompiled.synthesizedSources.some(
        (s) =>
          s.urlOrQuery.startsWith('openreview:') ||
          s.urlOrQuery.startsWith('hf:') ||
          s.urlOrQuery.includes('elvissaravia.com') ||
          s.urlOrQuery.includes('turingpost.com') ||
          s.urlOrQuery.includes('bycloud.ai')
      )
    ).toBe(false)
    expect(
      aiCompiled.synthesizedSources.some(
        (s) =>
          s.connectorType === 'arxiv' &&
          s.urlOrQuery.startsWith('arxiv-vetted:') &&
          s.status === 'active'
      )
    ).toBe(true)
    expect(
      aiCompiled.synthesizedSources.some(
        (s) =>
          s.connectorType === 'hackernews' &&
          s.urlOrQuery.startsWith('hn-topic:') &&
          s.urlOrQuery.toLowerCase().includes('recursive self-improvement')
      )
    ).toBe(true)

    // Non-AI research domain uses title-scoped ArXiv (ti:) with venue extraction
    const physCompiled = compileTopicIntent({
      id: 'topic-phys',
      name: 'Quantum Computing Research',
      description: 'QEC',
      keywords: ['QEC'],
      weight: 1.0,
      adaptiveThreshold: 0.34,
      color: null,
      lens: 'auto',
      enabled: true,
      createdAt: now,
    })
    expect(physCompiled.domain).toBe('science')
    expect(
      physCompiled.synthesizedSources.some(
        (s) => s.connectorType === 'arxiv' && s.urlOrQuery.includes('ti:')
      )
    ).toBe(true)

    // 2. Domain-contextual disambiguation: "RSI" under Finance expands to "relative strength index"
    const finCompiled = compileTopicIntent({
      id: 'topic-fin',
      name: 'Stock Trading & Markets',
      description: 'RSI, macroeconomics',
      keywords: ['RSI'],
      weight: 1.0,
      adaptiveThreshold: 0.34,
      color: null,
      lens: 'auto',
      enabled: true,
      createdAt: now,
    })
    expect(finCompiled.domain).toBe('finance')
    expect(finCompiled.facets.map((f) => f.canonical)).toContain(
      'relative strength index'
    )
    expect(finCompiled.expandedTopicText.toLowerCase()).not.toContain(
      'recursive self-improvement'
    )

    // 3. Provisioning for ONLY "AI & LLM Research" ("Generalization, RSI") enforces specificity guard
    const appDb = new AppDatabase(':memory:')
    const { app, syncEngine } = createServerApp(appDb)
    try {
      const res = await app.request('/api/onboarding/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topics: [
            {
              name: 'AI & LLM Research',
              description: 'Generalization, RSI',
              keywords: ['Generalization', 'RSI'],
              enabled: true,
            },
          ],
        }),
      })
      expect(res.status).toBe(200)
      const json = (await res.json()) as {
        sources: Array<{ name: string; connectorType: string; urlOrQuery: string }>
      }

      expect(
        json.sources.some(
          (s) =>
            s.connectorType === 'arxiv' &&
            s.urlOrQuery.startsWith('arxiv-vetted:') &&
            s.urlOrQuery.toLowerCase().includes('recursive self-improvement')
        )
      ).toBe(true)
      expect(
        json.sources.some(
          (s) =>
            s.connectorType === 'hackernews' &&
            s.urlOrQuery.startsWith('hn-topic:')
        )
      ).toBe(true)

      // Broad general-interest firehoses & unfiltered raw ArXiv MUST NOT drown out a narrow topic
      expect(json.sources.some((s) => s.urlOrQuery === 'top')).toBe(false)
      expect(json.sources.some((s) => s.urlOrQuery === 'cs.LG,cs.AI,cs.CL')).toBe(false)
      expect(json.sources.some((s) => s.name === 'OpenAI News')).toBe(false)
      expect(json.sources.some((s) => s.name === 'Simon Willison')).toBe(false)
      expect(json.sources.some((s) => s.name === 'Chip Huyen')).toBe(false)
    } finally {
      syncEngine.stop()
    }
  })

  it('automatically upgrades existing topics on DB reopen by muting legacy broad/deprecated AI-only firehoses', async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wirecut-upgrade-'))
    const dbPath = path.join(tmpDir, 'wirecut.db')

    try {
      const db1 = new AppDatabase(dbPath)
      const existingTopics = db1.listTopics()
      for (const t of existingTopics) db1.deleteTopic(t.id)
      const topic = db1.upsertTopic({
        name: 'AI & LLM Research',
        description: 'Generalization, RSI',
        keywords: ['Generalization', 'RSI'],
        enabled: true,
      })
      db1.db
        .prepare("DELETE FROM sources WHERE connector_type = 'arxiv'")
        .run()
      db1.upsertSource({
        connectorType: 'hackernews',
        name: 'Hacker News (Frontpage)',
        urlOrQuery: 'top',
        siteUrl: 'https://news.ycombinator.com',
        topicId: topic.id,
        status: 'active',
        trustScore: 0.72,
      })
      db1.upsertSource({
        connectorType: 'arxiv',
        name: 'OpenReview: Generalization (deprecated)',
        urlOrQuery: 'openreview:generalization',
        siteUrl: 'https://openreview.net',
        topicId: topic.id,
        status: 'active',
        trustScore: 0.72,
      })
      db1.upsertSource({
        connectorType: 'arxiv',
        name: 'ArXiv: RSI (legacy raw)',
        urlOrQuery: '(cat:cs.LG OR cat:cs.AI) AND all:"recursive self-improvement"',
        siteUrl: 'https://arxiv.org',
        topicId: topic.id,
        status: 'active',
        trustScore: 0.72,
      })
      db1.db.close()

      // Reopen DB -> startup migration reconciles sources automatically
      const db2 = new AppDatabase(dbPath)
      const sources = db2.listSources()
      const hnTop = sources.find(
        (s) => s.connectorType === 'hackernews' && s.urlOrQuery === 'top'
      )
      const deprecatedOr = sources.find(
        (s) => s.urlOrQuery === 'openreview:generalization'
      )
      const legacyRawArxiv = sources.find(
        (s) => s.name === 'ArXiv: RSI (legacy raw)'
      )
      expect(hnTop?.status).toBe('muted')
      expect(deprecatedOr?.status).toBe('muted')
      expect(legacyRawArxiv?.status).toBe('muted')
      expect(
        sources.some(
          (s) =>
            s.connectorType === 'arxiv' &&
            s.urlOrQuery.startsWith('arxiv-vetted:') &&
            s.status === 'active'
        )
      ).toBe(true)
      db2.db.close()
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }, 15000)

  it('separates peer review from builder adoption, flips ranking between Deep and Builder lenses, and attaches transparent signal badges', async () => {
    const { extractVenueFromText } = await import('../server/connectors/community.ts')
    expect(extractVenueFromText('Accepted to ICLR 2026 (Oral)')).toEqual({
      venue: 'ICLR 2026 Oral',
      tier: 'oral',
    })
    expect(extractVenueFromText('Withdrawn submission to ICLR 2026')).toBeNull()

    const appDb = new AppDatabase(':memory:')
    for (const t of appDb.listTopics()) {
      appDb.deleteTopic(t.id)
    }
    const researchTopic = appDb.upsertTopic({
      name: 'AI & LLM Research',
      description: 'Generalization, RSI',
      keywords: ['Generalization', 'RSI'],
      lens: 'researcher',
      enabled: true,
    })

    const paperSrc = appDb
      .listSources()
      .find(
        (s) =>
          s.connectorType === 'arxiv' &&
          s.urlOrQuery.startsWith('arxiv-vetted:')
      )!
    expect(paperSrc).toBeDefined()

    const nowMs = Date.now()
    const daysAgo = (d: number) => new Date(nowMs - d * 24 * 3600 * 1000).toISOString()

    // Ingest 5 items: two topically matched RSI + Generalization papers with different metric provenance
    // (ICLR 2026 Oral vs HF 220↑ / 3.5k★), an unvetted draft, a stale 320d archive, and an off-topic distractor
    ingestSourceItems(appDb, paperSrc, [
      {
        externalId: 'iclr-oral-rsi',
        url: 'https://openreview.net/forum?id=iclr2026oralrsi',
        title:
          '[Paper] Recursive Self-Improvement and Generalization in Language Models (Oral Paper)',
        snippet:
          'We analyze recursive self-improvement and out-of-distribution generalization in language models across iterative self-training loops.',
        publishedAt: daysAgo(25),
        scorePoints: 0,
        commentCount: 0,
        rawMeta: {
          signalKind: 'peer_review',
          venue: 'ICLR 2026 Oral',
          peerReviewTier: 'oral',
        },
      },
      {
        externalId: 'hf-harness-popular',
        url: 'https://arxiv.org/abs/2612.88001',
        title:
          '[Paper] Recursive Self-Improvement and Generalization in Language Models (Open Weights)',
        snippet:
          'We analyze recursive self-improvement and out-of-distribution generalization in language models across iterative self-training loops.',
        publishedAt: daysAgo(25),
        scorePoints: 220,
        commentCount: 8,
        rawMeta: {
          signalKind: 'practitioner_adoption',
          hfUpvotes: 220,
          githubStars: 3500,
          orgName: 'OpenLab',
        },
      },
      {
        externalId: 'arxiv-unvetted-draft',
        url: 'https://arxiv.org/abs/2612.99999',
        title:
          '[Paper] Preliminary Notes on Recursive Self-Improvement Prompts in Toy Tasks',
        snippet:
          'Draft notes evaluating recursive self-improvement heuristics on synthetic tasks.',
        publishedAt: daysAgo(2),
        scorePoints: 0,
        commentCount: 0,
        rawMeta: { signalKind: 'unvetted_preprint' },
      },
      {
        externalId: 'arxiv-stale-320d',
        url: 'https://arxiv.org/abs/2602.00001',
        title:
          '[Paper] Recursive Self-Improvement Survey (Old Archive)',
        snippet:
          'Survey on recursive self-improvement published over 300 days ago.',
        publishedAt: daysAgo(320),
        scorePoints: 50,
        rawMeta: {
          signalKind: 'peer_review',
          venue: 'ICML 2025',
          peerReviewTier: 'accepted',
        },
      },
      {
        externalId: 'off-topic-distractor',
        url: 'https://news.example.org/sourdough-hydration',
        title: 'Sourdough Bread Hydration Ratios for Crispy Artisan Crusts',
        snippet:
          'Baking tips for wild yeast fermentation, flour protein percentage, and Dutch oven steam.',
        publishedAt: daysAgo(1),
        scorePoints: 10,
      },
    ])

    // Pass 1: Researcher lens -> ICLR 2026 Oral MUST outrank HF 220↑ paper & unvetted draft!
    await recomputeAllClusterScores(appDb)
    const researcherAll = appDb.queryClusters({ includeGated: true })
    const oralUnderRes = researcherAll.find((c) =>
      c.representativeTitle.includes('(Oral Paper)')
    )!
    const hfUnderRes = researcherAll.find((c) =>
      c.representativeTitle.includes('(Open Weights)')
    )!
    const draftUnderRes = researcherAll.find((c) =>
      c.representativeTitle.includes('Toy Tasks')
    )!
    const staleUnderRes = researcherAll.find((c) =>
      c.representativeTitle.includes('Old Archive')
    )!

    expect(staleUnderRes.isGated).toBe(true)
    expect(oralUnderRes.finalScore).toBeGreaterThan(hfUnderRes.finalScore)
    expect(oralUnderRes.finalScore).toBeGreaterThan(draftUnderRes.finalScore)

    // Verify transparent self-explaining signal badges are hydrated on every cluster
    expect(oralUnderRes.activeLens).toBe('researcher')
    expect(
      oralUnderRes.signalBadges?.some(
        (b) => b.kind === 'peer_review' && b.label === 'ICLR 2026 Oral'
      )
    ).toBe(true)
    expect(
      hfUnderRes.signalBadges?.some(
        (b) =>
          b.kind === 'practitioner_adoption' &&
          b.label.includes('HF 220↑') &&
          b.biasWarning.toLowerCase().includes('theory')
      )
    ).toBe(true)
    expect(
      draftUnderRes.signalBadges?.some((b) => b.kind === 'unvetted_preprint')
    ).toBe(true)

    // Pass 2: Switch the EXACT same topic to AI Engineer lens -> HF 220↑ / 3.5k★ now outranks Oral!
    appDb.upsertTopic({
      id: researchTopic.id,
      name: researchTopic.name,
      description: researchTopic.description,
      keywords: researchTopic.keywords,
      lens: 'engineer',
      enabled: true,
    })
    await recomputeAllClusterScores(appDb)
    const engAll = appDb.queryClusters({ includeGated: true })
    const oralUnderEng = engAll.find((c) =>
      c.representativeTitle.includes('(Oral Paper)')
    )!
    const hfUnderEng = engAll.find((c) =>
      c.representativeTitle.includes('(Open Weights)')
    )!
    expect(hfUnderEng.activeLens).toBe('engineer')
    expect(hfUnderEng.finalScore).toBeGreaterThan(hfUnderRes.finalScore)
    expect(hfUnderEng.finalScore).toBeGreaterThan(oralUnderEng.finalScore)
  })

  it('supports configurable contentMix quotas and strict opt-out filtering while defaulting to unconstrained natural ranking', async () => {
    const appDb = new AppDatabase(':memory:')
    const { app, syncEngine } = createServerApp(appDb)
    try {
      appDb.reconcileOnboardingTopicsAndSources({
        topics: [
          {
            name: 'AI & LLM Research',
            description: 'Generalization, RSI',
            keywords: ['Generalization', 'RSI'],
            lens: 'researcher',
            enabled: true,
          },
        ],
      })
      const topic = appDb.listTopics()[0]
      expect(compileTopicIntent(topic).contentMix.primaryKind).toBeNull()

      const paperSrc = appDb
        .listSources()
        .find(
          (s) =>
            s.connectorType === 'arxiv' &&
            s.urlOrQuery.startsWith('arxiv-vetted:')
        )!
      expect(paperSrc).toBeDefined()

      const nowMs = Date.now()
      const daysAgo = (d: number) =>
        new Date(nowMs - d * 24 * 3600 * 1000).toISOString()

      const distinctPapers = [
        'PAC-Bayes Bounds for Out-of-Distribution Generalization in Transformers',
        'Iterative Self-Play Convergence in Recursive Self-Improvement Loops',
        'Compositional Generalization Under Length and Distribution Shift',
        'Verifiable Self-Improvement for Mathematical Theorem Proving',
        'Spectral Scaling Laws of Generalization Error in Large Language Models',
        'Meta-Learned Curricula for Recursive Self-Improving Agents',
        'In-Context Generalization Beyond Pretraining Mixtures',
        'Theoretical Limits of Synthetic Data Self-Training Without Collapse',
      ]

      ingestSourceItems(appDb, paperSrc, [
        ...distinctPapers.map((pTitle, idx) => ({
          externalId: `paper-rsi-${idx}`,
          url: `https://arxiv.org/abs/2612.9000${idx}`,
          title: `[Paper] ${pTitle}`,
          snippet: `Research analyzing ${pTitle.toLowerCase()} with formal proofs and controlled benchmarks.`,
          publishedAt: daysAgo(5 + idx),
          scorePoints: 0,
          rawMeta: {
            signalKind: 'peer_review',
            venue: 'ICML 2026',
            peerReviewTier: 'accepted',
          },
        })),
        {
          externalId: 'policy-1',
          url: 'https://policy.example.org/compute-scaling-2026',
          title: 'Compute Scaling Policy and Self-Improvement Regulation',
          snippet:
            'Empirical analysis of compute budgets, scaling laws, and recursive self-improvement policy milestones.',
          publishedAt: daysAgo(3),
          scorePoints: 0,
          rawMeta: {
            contentKind: 'industry_policy',
          },
        },
        {
          externalId: 'gh-bench-1',
          url: 'https://github.com/open-eval/rsi-generalization-bench',
          title:
            'open-eval/rsi-generalization-bench — Open benchmark for LLM generalization and self-improvement',
          snippet:
            'Reproducible evaluation harness and benchmark suite for AI language model generalization and self-improvement research.',
          publishedAt: daysAgo(4),
          scorePoints: 180,
          rawMeta: {
            signalKind: 'practitioner_adoption',
            contentKind: 'release',
            githubStars: 1400,
          },
        },
        {
          externalId: 'cfp-workshop-1',
          url: 'https://gen-workshop.example.org/',
          title:
            '[CFP / Workshop] Workshop on Generalization and Self-Improving Systems',
          snippet:
            'Call for papers on out-of-distribution generalization, language models, and recursive self-improvement.',
          publishedAt: daysAgo(2),
          scorePoints: 0,
          rawMeta: {
            signalKind: 'venue_call',
            contentKind: 'opportunity',
            venue: 'CFP · 2027 Workshop',
          },
        },
        {
          externalId: 'off-topic-cooking',
          url: 'https://cooking.example.org/pasta-water',
          title: 'Salting Pasta Water for Traditional Italian Carbonara',
          snippet: 'Kitchen tips for pecorino romano, guanciale, and emulsified egg yolk sauces.',
          publishedAt: daysAgo(1),
          scorePoints: 5,
        },
        {
          externalId: 'off-topic-garden',
          url: 'https://garden.example.org/tomato-pruning',
          title: 'Pruning Heirloom Tomato Vines for Late Summer Harvests',
          snippet: 'Soil pH, drip irrigation schedules, and companion planting with basil.',
          publishedAt: daysAgo(1),
          scorePoints: 5,
        },
        {
          externalId: 'off-topic-cycling',
          url: 'https://cycling.example.org/gravel-tires',
          title: 'Tubeless Gravel Tire Pressure Guide for Wet Mountain Trails',
          snippet: 'Comparing 42mm casing suppleness, sealant volume, and rim internal width.',
          publishedAt: daysAgo(1),
          scorePoints: 5,
        },
      ])

      await recomputeAllClusterScores(appDb)

      // 1. Direct ?contentKind=opportunity stream filter returns ONLY opportunities
      const oppOnlyRes = await app.request(
        '/api/stream?limit=10&contentKind=opportunity'
      )
      const oppOnlyJson = (await oppOnlyRes.json()) as {
        clusters: Array<{ contentKind?: string }>
      }
      expect(oppOnlyJson.clusters.length).toBeGreaterThanOrEqual(1)
      expect(
        oppOnlyJson.clusters.every((c) => c.contentKind === 'opportunity')
      ).toBe(true)

      // 2. User-configured primaryKind quota + strict opt-out filtering via topic contentMix
      const updateRes = await app.request('/api/topics', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: topic.id,
          name: topic.name,
          description: topic.description,
          lens: 'researcher',
          contentMix: {
            primaryKind: 'paper',
            primaryShare: 0.75,
            enabledKinds: ['paper', 'essay', 'release', 'discussion'],
          },
          enabled: true,
        }),
      })
      expect(updateRes.status).toBe(200)

      const filteredRes = await app.request('/api/stream?limit=20')
      const filteredJson = (await filteredRes.json()) as {
        clusters: Array<{ contentKind?: string }>
      }
      expect(
        filteredJson.clusters.some(
          (c) =>
            c.contentKind === 'opportunity' ||
            c.contentKind === 'industry_policy'
        )
      ).toBe(false)
      expect(filteredJson.clusters.some((c) => c.contentKind === 'paper')).toBe(
        true
      )
    } finally {
      syncEngine.stop()
      appDb.db.close()
    }
  }, 15000)

  it('applies continuous time-decayed velocity across community & social signals and prioritizes explicit topic keywords over prose descriptions', () => {
    const signals = extractClusterSignals(
      [
        {
          connectorType: 'hackernews',
          sourceName: 'Hacker News',
          scorePoints: 140,
          commentCount: 65,
          rawMetaJson: JSON.stringify({
            signalKind: 'generalist_discussion',
            hnPoints: 140,
            hnComments: 65,
          }),
        },
        {
          connectorType: 'bluesky',
          sourceName: 'Bluesky Voices',
          scorePoints: 45,
          commentCount: 12,
          rawMetaJson: null,
        },
      ],
      2
    )

    const engineerScore = computeLensWeightedSignal(signals, 'engineer')
    const researcherScore = computeLensWeightedSignal(signals, 'researcher')
    const balancedScore = computeLensWeightedSignal(signals, 'balanced')
    expect(engineerScore).toBeGreaterThan(researcherScore)
    expect(balancedScore).toBeGreaterThan(0)

    const badges = buildClusterSignalBadges(signals, 2)
    expect(badges.some((b) => b.label.includes('HN 140 pts'))).toBe(true)
    expect(badges.some((b) => b.label.includes('Bluesky'))).toBe(true)
    expect(badges.some((b) => b.label === '2 sources')).toBe(true)

    // Explicit keywords take priority over prose descriptions so generic words never leak into queries
    const compiled = compileTopicIntent({
      id: 't-sys',
      name: 'Distributed Systems & Databases',
      description: 'Deep technical articles on Raft consensus and LSM storage',
      keywords: ['Raft', 'LSM'],
      weight: 1,
      adaptiveThreshold: 0,
      color: null,
      lens: 'auto',
      enabled: true,
      createdAt: new Date().toISOString(),
    })
    expect(compiled.facets.map((f) => f.raw)).toEqual(['Raft', 'LSM'])
    expect(
      compiled.synthesizedSources.some((s) =>
        s.urlOrQuery.toLowerCase().includes('deep technical articles')
      )
    ).toBe(false)
  })

  it('penalizes repetitive near-duplicate rehashes via local ONNX embedding novelty while surfacing distinct fresh angles in any domain', async () => {
    const appDb = new AppDatabase(':memory:')
    try {
      for (const t of appDb.listTopics()) appDb.deleteTopic(t.id)
      appDb.upsertTopic({
        name: 'Systems & Databases',
        description: 'SQLite, Postgres, Linux kernel, storage engines, Rust',
        keywords: ['SQLite', 'Postgres', 'Linux', 'storage', 'Rust'],
        lens: 'balanced',
        enabled: true,
      })

      const src = appDb.upsertSource({
        connectorType: 'rss',
        name: 'Systems Feed',
        urlOrQuery: 'https://systems.example.org/feed.xml',
        siteUrl: 'https://systems.example.org',
        status: 'active',
        trustScore: 0.72,
      })

      const nowMs = Date.now()
      const hoursAgo = (h: number) =>
        new Date(nowMs - h * 3600 * 1000).toISOString()

      // 4 near-identical derivative rehashes of the exact same SQLite WAL article + 1 distinct relevant storage engine article
      ingestSourceItems(appDb, src, [
        {
          externalId: 'dup-1',
          url: 'https://systems.example.org/sqlite-wal-1',
          title: 'Understanding SQLite WAL Mode Checkpointing Performance',
          snippet:
            'A walkthrough of SQLite write-ahead log checkpoint frames, fsync overhead, and busy timeout tuning for concurrent readers.',
          publishedAt: hoursAgo(6),
        },
        {
          externalId: 'dup-2',
          url: 'https://systems.example.org/sqlite-wal-2',
          title: 'Guide to SQLite WAL Mode Checkpointing Performance Tuning',
          snippet:
            'Explaining SQLite write-ahead log checkpoint frames, fsync overhead, and busy timeout tuning for concurrent readers.',
          publishedAt: hoursAgo(6),
        },
        {
          externalId: 'dup-3',
          url: 'https://systems.example.org/sqlite-wal-3',
          title: 'SQLite WAL Mode Checkpointing Performance Explained',
          snippet:
            'Overview of SQLite write-ahead log checkpoint frames, fsync overhead, and busy timeout tuning for concurrent readers.',
          publishedAt: hoursAgo(6),
        },
        {
          externalId: 'dup-4',
          url: 'https://systems.example.org/sqlite-wal-4',
          title: 'Deep Dive: SQLite WAL Mode Checkpointing Performance',
          snippet:
            'Notes on SQLite write-ahead log checkpoint frames, fsync overhead, and busy timeout tuning for concurrent readers.',
          publishedAt: hoursAgo(6),
        },
        {
          externalId: 'distinct-1',
          url: 'https://systems.example.org/io-uring-postgres',
          title: 'Postgres Asynchronous I/O Benchmarks on Linux io_uring Storage Engines',
          snippet:
            'Measuring direct I/O throughput, NVMe queue depth, and kernel page-cache bypass in PostgreSQL 18 on Linux.',
          publishedAt: hoursAgo(6),
        },
      ])

      await recomputeAllClusterScores(appDb)
      const ranked = appDb.queryClusters({ includeGated: true })
      const distinct = ranked.find((c) =>
        c.representativeTitle.includes('io_uring')
      )!
      const avgDupScore =
        ranked
          .filter((c) => c.representativeTitle.includes('WAL Mode'))
          .reduce((acc, c) => acc + c.finalScore, 0) / 4

      expect(distinct).toBeDefined()
      expect(distinct.finalScore).toBeGreaterThan(avgDupScore)
    } finally {
      appDb.db.close()
    }
  }, 15000)

  it('normalizes engagement per channel so HN point scales do not bury Lobsters/RSS and breaks HN monoculture streaks in Stage-3 reranking', async () => {
    const appDb = new AppDatabase(':memory:')
    try {
      for (const t of appDb.listTopics()) appDb.deleteTopic(t.id)
      appDb.upsertTopic({
        name: 'Systems & Databases',
        description: 'Distributed databases, Linux kernel, storage engines, Rust',
        keywords: ['databases', 'Linux', 'storage', 'Rust'],
        lens: 'balanced',
        enabled: true,
      })

      const hnSource = appDb.upsertSource({
        connectorType: 'hackernews',
        name: 'Hacker News (Frontpage)',
        urlOrQuery: 'top',
        siteUrl: 'https://news.ycombinator.com',
        status: 'active',
        trustScore: 0.72,
      })
      const lobstersSource = appDb.upsertSource({
        connectorType: 'lobsters',
        name: 'Lobsters (Hottest)',
        urlOrQuery: 'hottest',
        siteUrl: 'https://lobste.rs',
        status: 'active',
        trustScore: 0.72,
      })

      const nowIso = new Date(Date.now() - 4 * 3600 * 1000).toISOString()

      // 5 distinct HN items spanning 200-500 pts (median ~350) + 5 distinct Lobsters items spanning 5-55 pts (standout at 55)
      const hnTitles = [
        'PostgreSQL B-Tree Vacuum Internals in Production',
        'RocksDB Compaction Tuning for NVMe Clusters',
        'Linux eBPF Socket Tracing Without Overhead',
        'Rust Async Runtime Work-Stealing Scheduler Design',
        'SQLite WAL Mode Checkpointing Under High Concurrency',
      ]
      ingestSourceItems(
        appDb,
        hnSource,
        [200, 260, 320, 400, 500].map((pts, i) => ({
          externalId: `hn-${i}`,
          url: `https://hn-bench.example.org/storage-${i}`,
          title: hnTitles[i],
          snippet:
            'Notes on distributed database write-ahead logs, Linux io_uring, and Rust storage engine internals.',
          publishedAt: nowIso,
          scorePoints: pts,
          commentCount: Math.round(pts * 0.3),
        }))
      )

      const lobTitles = [
        'FreeBSD ZFS ARC Cache Eviction Strategies',
        'DuckDB Vectorized Columnar Execution Engine Notes',
        'Linux Kernel Page Cache Writeback Throttling Explained',
        'FoundationDB Deterministic Simulation Testing Guide',
        'TigerBeetle io_uring Storage Engine Benchmarks in Rust',
      ]
      ingestSourceItems(
        appDb,
        lobstersSource,
        [5, 8, 12, 18, 55].map((pts, i) => ({
          externalId: `lob-${i}`,
          url: `https://lob-bench.example.org/storage-${i}`,
          title: lobTitles[i],
          snippet:
            'Notes on distributed database write-ahead logs, Linux io_uring, and Rust storage engine internals.',
          publishedAt: nowIso,
          scorePoints: pts,
          commentCount: Math.round(pts * 0.4),
        }))
      )

      await recomputeAllClusterScores(appDb)
      const ranked = appDb.queryClusters({ includeGated: true })
      const topLobsters = ranked.find((c) =>
        c.canonicalUrl.includes('lob-bench.example.org/storage-4')
      )!
      const midHn = ranked.find((c) =>
        c.canonicalUrl.includes('hn-bench.example.org/storage-1')
      )!

      // Standout 55-pt Lobsters story (+1.8σ on Lobsters) must outrank below-median 260-pt HN story (-0.6σ on HN)
      expect(topLobsters).toBeDefined()
      expect(midHn).toBeDefined()
      expect(topLobsters.finalScore).toBeGreaterThan(midHn.finalScore)

      // Stage-3 connector diversity: 6 HN items with 6 distinct sourceIds + 3 RSS items slightly lower scored
      const makeMockCluster = (
        id: string,
        connectorType: 'hackernews' | 'rss',
        sourceId: string,
        finalScore: number
      ): StoryCluster => ({
        id,
        canonicalUrl: `https://example.org/${id}`,
        representativeTitle: `Story ${id}`,
        author: null,
        snippet: 'Detailed technical analysis.',
        summaryTakeaway: null,
        whyItMatters: null,
        primaryTopicId: 't1',
        primaryTopicName: 'Systems',
        semanticScore: 0.7,
        isGated: false,
        staged: false,
        tier1Score: finalScore,
        finalScore,
        sourceCount: 1,
        discussionPoints: connectorType === 'hackernews' ? 300 : 0,
        commentCount: 50,
        firstSeenAt: nowIso,
        publishedAt: nowIso,
        readAt: null,
        savedAt: null,
        feedback: 0,
        sources: [
          {
            itemId: `i-${id}`,
            sourceId,
            sourceName: sourceId,
            connectorType,
            sourceStatus: 'active',
            url: `https://example.org/${id}`,
            commentsUrl: null,
            scorePoints: 0,
            commentCount: 0,
          },
        ],
      })

      const pool = [
        makeMockCluster('hn-1', 'hackernews', 'hn-src-1', 84),
        makeMockCluster('hn-2', 'hackernews', 'hn-src-2', 83.5),
        makeMockCluster('hn-3', 'hackernews', 'hn-src-3', 83),
        makeMockCluster('hn-4', 'hackernews', 'hn-src-4', 82.5),
        makeMockCluster('hn-5', 'hackernews', 'hn-src-5', 82),
        makeMockCluster('hn-6', 'hackernews', 'hn-src-6', 81.5),
        makeMockCluster('rss-1', 'rss', 'rss-blog-1', 80.5),
        makeMockCluster('rss-2', 'rss', 'rss-blog-2', 80.2),
        makeMockCluster('rss-3', 'rss', 'rss-blog-3', 79.9),
      ]

      const mixed = diversifyClusters([...pool], new Map(), {
        limit: 6,
        mode: 'balanced',
        explorationMode: 'off',
        skipTopicDiversity: true,
      })
      const rssInTop6 = mixed.filter(
        (c) => c.sources[0]?.connectorType === 'rss'
      ).length
      // Even though all 6 HN items have distinct sourceIds and higher raw scores, RSS must be interleaved
      expect(mixed[0].id).toBe('hn-1')
      expect(rssInTop6).toBeGreaterThanOrEqual(2)
    } finally {
      appDb.db.close()
    }
  }, 15000)

  it('builds live web-search payloads across OpenRouter, Gemini, Perplexity, OpenAI, and Anthropic and resolves Bluesky/ArXiv feeds', async () => {
    const { buildWebSearchRequest } = await import('../server/llm/adapter.ts')
    const { discoverFeedsFromUrl } = await import('../server/connectors/rss.ts')

    const orReq = buildWebSearchRequest(
      {
        provider: 'openrouter',
        apiKey: 'sk-or-test-key',
        model: 'google/gemini-2.5-flash',
        webSearchEnabled: true,
      },
      'sys',
      'usr'
    )
    expect(orReq.usedWebSearch).toBe(true)
    expect(orReq.model).toBe('google/gemini-2.5-flash:online')

    const gemReq = buildWebSearchRequest(
      {
        provider: 'gemini',
        apiKey: 'AIza-test-key',
        model: 'gemini-2.5-flash',
        webSearchEnabled: true,
      },
      'sys',
      'usr'
    )
    expect(gemReq.usedWebSearch).toBe(true)
    expect(gemReq.parser).toBe('gemini_native')
    expect(gemReq.endpoint).toContain(':generateContent')
    expect(gemReq.headers['x-goog-api-key']).toBe('AIza-test-key')
    expect(gemReq.body.tools).toEqual([{ google_search: {} }])

    const pplxReq = buildWebSearchRequest(
      {
        provider: 'perplexity',
        apiKey: 'pplx-test-key',
        model: 'sonar-pro',
        webSearchEnabled: true,
      },
      'sys',
      'usr'
    )
    expect(pplxReq.usedWebSearch).toBe(true)
    expect(pplxReq.endpoint).toBe('https://api.perplexity.ai/chat/completions')

    const oaiReq = buildWebSearchRequest(
      {
        provider: 'openai',
        apiKey: 'sk-test-key',
        model: 'gpt-4o-mini',
        webSearchEnabled: true,
      },
      'sys',
      'usr'
    )
    expect(oaiReq.parser).toBe('openai_responses')
    expect(oaiReq.endpoint).toBe('https://api.openai.com/v1/responses')

    const antReq = buildWebSearchRequest(
      {
        provider: 'anthropic',
        apiKey: 'sk-ant-test-key',
        model: 'claude-3-5-haiku-latest',
        webSearchEnabled: true,
      },
      'sys',
      'usr'
    )
    expect(antReq.parser).toBe('anthropic')
    expect(antReq.usedWebSearch).toBe(true)
    expect(Array.isArray(antReq.body.tools)).toBe(true)

    const ollamaReq = buildWebSearchRequest(
      { provider: 'ollama', apiKey: '', model: 'llama3.2' },
      'sys',
      'usr'
    )
    expect(ollamaReq.usedWebSearch).toBe(false)

    // Protocol auto-discovery for Bluesky profiles & ArXiv categories
    const bsky = await discoverFeedsFromUrl(
      'https://bsky.app/profile/danluu.bsky.social'
    )
    expect(bsky).toHaveLength(1)
    expect(bsky[0].connectorType).toBe('bluesky')
    expect(bsky[0].urlOrQuery).toBe('actors:danluu.bsky.social')

    const arxiv = await discoverFeedsFromUrl(
      'https://arxiv.org/list/cs.DB/recent'
    )
    expect(arxiv).toHaveLength(1)
    expect(arxiv[0].connectorType).toBe('arxiv')
    expect(arxiv[0].urlOrQuery).toBe('cs.DB')

    const lobstersRss = await discoverFeedsFromUrl(
      'https://lobste.rs/t/databases.rss'
    )
    expect(lobstersRss).toHaveLength(1)
    expect(lobstersRss[0].connectorType).toBe('lobsters')
    expect(lobstersRss[0].urlOrQuery).toBe('tag:databases')

    const gemDefault = buildWebSearchRequest(
      {
        provider: 'gemini',
        apiKey: 'AIza-test-key',
        model: '',
        webSearchEnabled: true,
      },
      'sys',
      'usr'
    )
    expect(gemDefault.model).toBe('gemini-flash-latest')
  })

  it('runs Deep 2-Pass Source Scout using explicit taste history, blocks pop-tech mills, and identifies broad firehoses', async () => {
    const { buildScoutContext, runWebSearchScout, verifyAndAuditScoutCandidate } =
      await import('../server/pipeline/sourceScout.ts')
    const appDb = new AppDatabase(':memory:')
    try {
      for (const t of appDb.listTopics()) appDb.deleteTopic(t.id)
      const topic = appDb.upsertTopic({
        name: 'Distributed Storage & Databases',
        description: 'SQLite, Postgres, LSM trees, io_uring, Raft',
        keywords: ['SQLite', 'Postgres', 'LSM', 'io_uring', 'Raft'],
        lens: 'engineer',
        enabled: true,
      })

      const hnFirehose = appDb.upsertSource({
        connectorType: 'hackernews',
        name: 'HN Search: storage',
        urlOrQuery: 'search:storage',
        siteUrl: 'https://hn.algolia.com/?q=storage',
        topicId: topic.id,
        status: 'active',
      })
      const existingBlog = appDb.upsertSource({
        connectorType: 'rss',
        name: 'Existing Blog',
        urlOrQuery: 'https://existing.example.org/feed.xml',
        siteUrl: 'https://existing.example.org',
        topicId: topic.id,
        status: 'active',
      })

      // Record explicit positive & negative feedback to test altitude calibration
      ingestSourceItems(appDb, existingBlog, [
        {
          externalId: 'pos-1',
          url: 'https://existing.example.org/io-uring-internals',
          title: 'Deep Dive into Linux io_uring Direct I/O Queues',
          snippet: 'Kernel ring buffers and NVMe storage engine latency.',
          publishedAt: new Date().toISOString(),
        },
        {
          externalId: 'neg-1',
          url: 'https://existing.example.org/top-10-ai-hype',
          title: '10 Ways AI Will Replace Every Database Admin Tomorrow',
          snippet: 'Generic marketing predictions.',
          publishedAt: new Date().toISOString(),
        },
      ])
      const clusters = appDb.queryClusters({ includeGated: true })
      const posCluster = clusters.find((c) =>
        c.representativeTitle.includes('io_uring')
      )!
      const negCluster = clusters.find((c) =>
        c.representativeTitle.includes('10 Ways')
      )!
      appDb.recordClusterInteraction(posCluster.id, { feedback: 1 })
      appDb.recordClusterInteraction(negCluster.id, { feedback: -1 })

      // Context respects includeTasteHistory flag
      const ctxWithTaste = buildScoutContext(appDb, {
        topicId: topic.id,
        includeTasteHistory: true,
      })
      expect(ctxWithTaste.usedTasteHistory).toBe(true)
      expect(ctxWithTaste.positiveFeedback[0]?.title).toContain('io_uring')
      expect(ctxWithTaste.negativeFeedback[0]?.title).toContain('10 Ways')

      const ctxNoTaste = buildScoutContext(appDb, {
        topicId: topic.id,
        includeTasteHistory: false,
      })
      expect(ctxNoTaste.usedTasteHistory).toBe(false)
      expect(ctxNoTaste.positiveFeedback).toHaveLength(0)

      // Configure search-capable provider in profile
      appDb.updateProfile({
        llmConfig: {
          provider: 'openrouter',
          apiKey: 'sk-or-test-123456',
          model: 'google/gemini-2.5-flash:online',
          webSearchEnabled: true,
        },
      })

      let llmCalls = 0
      const mockCallLlm = async () => {
        llmCalls += 1
        if (llmCalls === 1) {
          return {
            usedWebSearch: true,
            model: 'google/gemini-2.5-flash:online',
            citations: ['https://techcrunch.com', 'https://use-the-index-luke.com'],
            text: JSON.stringify({
              blindspotSummary:
                'Missing independent database internals practitioners and skeptical benchmarkers.',
              anchorMinds: ['Markus Winand (use-the-index-luke.com)'],
              candidates: [
                {
                  name: 'TechCrunch Databases',
                  authorOrOrg: 'TechCrunch',
                  siteUrl: 'https://techcrunch.com/databases',
                  epistemicRole: 'primary_practitioner',
                  rationale: 'Covers startup announcements.',
                  blindspotCovered: 'News',
                  knownBias: 'PR-heavy',
                  scope: 'topic',
                  targetTopicName: topic.name,
                },
                {
                  name: 'Use The Index, Luke',
                  authorOrOrg: 'Markus Winand',
                  siteUrl: 'https://use-the-index-luke.com',
                  feedUrl: 'https://use-the-index-luke.com/blog/feed',
                  connectorHint: 'rss',
                  epistemicRole: 'primary_practitioner',
                  rationale: 'Primary SQL indexing & B-Tree internals reference.',
                  blindspotCovered: 'Deep SQL query planner internals',
                  knownBias: 'Focused on relational SQL engines.',
                  scope: 'topic',
                  targetTopicName: topic.name,
                },
              ],
            }),
          }
        }
        return {
          usedWebSearch: true,
          model: 'google/gemini-2.5-flash:online',
          citations: [],
          text: JSON.stringify({
            candidates: [
              {
                name: 'Phil Eaton Notes',
                authorOrOrg: 'Phil Eaton',
                siteUrl: 'https://notes.eatonphil.com',
                feedUrl: 'https://notes.eatonphil.com/rss.xml',
                connectorHint: 'rss',
                epistemicRole: 'skeptic_contrarian',
                rationale: 'First-hand storage engine implementations & peer interviews.',
                blindspotCovered: 'Hands-on storage engine internals & skepticism',
                knownBias: 'Systems-heavy engineering focus.',
                scope: 'global',
                targetTopicName: topic.name,
              },
            ],
          }),
        }
      }

      const scoutRes = await runWebSearchScout(
        appDb,
        { topicId: topic.id, depth: 'deep', includeTasteHistory: true },
        {
          callLlm: mockCallLlm,
          verifyCandidate: async (db, raw, ctx, existingKeys, existingHosts, topicVecs, antiVec) => {
            // Let blocked news mills run through real verifier to confirm hard blocklist
            if (raw.siteUrl.includes('techcrunch.com')) {
              return verifyAndAuditScoutCandidate(
                db,
                raw,
                ctx,
                existingKeys,
                existingHosts,
                topicVecs,
                antiVec
              )
            }
            return {
              id: `ver-${raw.name}`,
              name: raw.name,
              authorOrOrg: raw.authorOrOrg || raw.name,
              connectorType: 'rss',
              urlOrQuery: raw.feedUrl || raw.siteUrl,
              siteUrl: raw.siteUrl,
              epistemicRole: raw.epistemicRole,
              rationale: raw.rationale,
              blindspotCovered: raw.blindspotCovered,
              knownBias: raw.knownBias,
              recommendedScope: raw.scope,
              recommendedTopicId: raw.scope === 'global' ? null : topic.id,
              recommendedTopicName: raw.scope === 'global' ? null : topic.name,
              status: 'verified',
              verifiedPostsPerMonth: 2.4,
              daysSinceLatestPost: 5,
              verifiedAvgWords: 2100,
              sampleTitles: ['Sample Deep Storage Post'],
              semanticAlignment: 0.74,
              antiInterestWarning: null,
            }
          },
        }
      )

      expect(llmCalls).toBe(2)
      expect(scoutRes.usedWebSearch).toBe(true)
      expect(scoutRes.verified).toHaveLength(2)
      expect(scoutRes.discarded).toHaveLength(1)
      expect(scoutRes.discarded[0].status).toBe('rejected_low_quality')
      expect(scoutRes.discarded[0].rejectionReason).toContain('techcrunch.com')
      expect(
        scoutRes.broadFirehoses.some((f) => f.sourceId === hnFirehose.id)
      ).toBe(true)
    } finally {
      appDb.db.close()
    }
  })

  it('applies scouted sources via POST /api/sources/scout/apply with scoutMeta, soft topic scoping, and optional firehose muting', async () => {
    const appDb = new AppDatabase(':memory:')
    const { app, syncEngine } = createServerApp(appDb)
    try {
      for (const t of appDb.listTopics()) appDb.deleteTopic(t.id)
      const topic = appDb.upsertTopic({
        name: 'Distributed Databases',
        description: 'Storage engines and consensus',
        keywords: ['Storage', 'Consensus'],
        enabled: true,
      })
      const firehose = appDb.upsertSource({
        connectorType: 'hackernews',
        name: 'HN Search: Consensus',
        urlOrQuery: 'search:Consensus',
        siteUrl: 'https://hn.algolia.com/?q=Consensus',
        topicId: topic.id,
        status: 'active',
      })

      const applyRes = await app.request('/api/sources/scout/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sources: [
            {
              connectorType: 'bluesky',
              name: 'Specialist Researcher',
              urlOrQuery: 'actors:specialist.bsky.social',
              siteUrl: 'https://bsky.app/profile/specialist.bsky.social',
              topicId: topic.id,
              status: 'active',
              scoutMeta: {
                epistemicRole: 'research_frontier',
                rationale: 'Publishes primary distributed consensus proofs.',
                blindspotCovered: 'Formal verification angle',
                knownBias: 'Theory-leaning',
                verifiedPostsPerMonth: 4,
                scoutedForTopics: [topic.name],
                scoutedAt: new Date().toISOString(),
              },
            },
            {
              connectorType: 'bluesky',
              name: 'Polymath Engineer',
              urlOrQuery: 'actors:polymath.bsky.social',
              siteUrl: 'https://bsky.app/profile/polymath.bsky.social',
              topicId: null,
              status: 'active',
              scoutMeta: {
                epistemicRole: 'skeptic_contrarian',
                rationale: 'Writes cross-domain systems & hardware critiques.',
                blindspotCovered: 'Cross-domain skepticism',
                knownBias: 'Critical of cloud lock-in',
                verifiedPostsPerMonth: 2,
                scoutedForTopics: [topic.name],
                scoutedAt: new Date().toISOString(),
              },
            },
          ],
          muteSourceIds: [firehose.id],
        }),
      })

      expect(applyRes.status).toBe(200)
      const json = (await applyRes.json()) as {
        addedCount: number
        mutedCount: number
        sources: StoryCluster[]
      }
      expect(json.addedCount).toBe(2)
      expect(json.mutedCount).toBe(1)

      const savedSpecialist = appDb
        .listSources()
        .find((s) => s.name === 'Specialist Researcher')!
      const savedPolymath = appDb
        .listSources()
        .find((s) => s.name === 'Polymath Engineer')!
      const mutedFirehose = appDb.getSourceById(firehose.id)!

      expect(savedSpecialist.scoutMeta?.epistemicRole).toBe('research_frontier')
      expect(savedSpecialist.topicId).toBe(topic.id)
      expect(savedPolymath.topicId).toBeNull()
      expect(mutedFirehose.status).toBe('muted')

      // Soft topic scoping check: deleting the topic removes unengaged topic-scoped specialist
      // while preserving the cross-topic (topicId: null) polymath source!
      appDb.deleteTopic(topic.id)
      expect(
        appDb.listSources().some((s) => s.name === 'Specialist Researcher')
      ).toBe(false)
      expect(
        appDb.listSources().some((s) => s.name === 'Polymath Engineer')
      ).toBe(true)
    } finally {
      syncEngine.stop()
      appDb.db.close()
    }
  })

  it('lists configurable LLM models via /api/llm/models, blocks SSRF base URLs, and honors per-run scout model overrides', async () => {
    const { runWebSearchScout } = await import('../server/pipeline/sourceScout.ts')
    const appDb = new AppDatabase(':memory:')
    const { app, syncEngine } = createServerApp(appDb)
    try {
      // 1. Perplexity preset listing (no /models endpoint on Perplexity)
      const pplxRes = await app.request('/api/llm/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'perplexity' }),
      })
      expect(pplxRes.status).toBe(200)
      const pplxData = (await pplxRes.json()) as {
        provider: string
        source: string
        models: Array<{ id: string }>
      }
      expect(pplxData.provider).toBe('perplexity')
      expect(pplxData.source).toBe('preset')
      expect(pplxData.models.map((m) => m.id)).toContain('sonar-pro')
      expect(pplxData.models.map((m) => m.id)).toContain('sonar-deep-research')

      // 2. Provider without key falls back cleanly to curated presets
      const openaiRes = await app.request('/api/llm/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'openai', apiKey: '' }),
      })
      expect(openaiRes.status).toBe(200)
      const openaiData = (await openaiRes.json()) as {
        models: Array<{ id: string }>
        source: string
      }
      expect(openaiData.source).toBe('preset')
      expect(openaiData.models.map((m) => m.id)).toContain('gpt-4o-mini')

      // 3. SSRF protection on custom non-Ollama baseUrl
      const ssrfRes = await app.request('/api/llm/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'cheaperinference',
          apiKey: 'sk-test-123456',
          baseUrl: 'http://127.0.0.1:8080/v1',
        }),
      })
      expect(ssrfRes.status).toBe(400)

      // 4. Per-run model override in runWebSearchScout does not overwrite saved default model
      appDb.updateProfile({
        llmConfig: {
          provider: 'gemini',
          model: 'gemini-flash-latest',
          apiKey: 'test-key-1234567890',
          webSearchEnabled: true,
        },
      })
      const topic = appDb.upsertTopic({
        name: 'Compilers',
        description: 'LLVM, register allocation, IR design',
        enabled: true,
      })

      const seenModels: string[] = []
      const run = await runWebSearchScout(
        appDb,
        {
          topicId: topic.id,
          depth: 'fast',
          model: 'gemini-2.5-pro',
        },
        {
          callLlm: async (cfg) => {
            seenModels.push(cfg.model)
            return {
              text: JSON.stringify({
                blindspotSummary: 'Needs compiler backend practitioners.',
                candidates: [],
              }),
              usedWebSearch: true,
              model: cfg.model,
              citations: [],
            }
          },
        }
      )

      expect(seenModels).toEqual(['gemini-2.5-pro'])
      expect(run.model).toBe('gemini-2.5-pro')
      expect(appDb.getProfile().llmConfig.model).toBe('gemini-flash-latest')
    } finally {
      syncEngine.stop()
      appDb.db.close()
    }
  })

  it('prevents curated scouted primary sources from being starved by narrow-keyword z-score gating while still gating off-topic chatter', async () => {
    const appDb = new AppDatabase(':memory:')
    try {
      for (const t of appDb.listTopics()) appDb.deleteTopic(t.id)
      const topic = appDb.upsertTopic({
        name: 'Distributed Storage & Databases',
        description:
          'Consensus protocols, LSM-trees, storage engine internals, deterministic simulation testing, formal verification',
        keywords: ['Consensus', 'LSM-tree', 'Jepsen'],
        lens: 'researcher',
        enabled: true,
      })

      const scoutedBlog = appDb.upsertSource({
        connectorType: 'rss',
        name: 'Murat Demirbas Blog',
        urlOrQuery: 'https://muratbuffalo.blogspot.com/feeds/posts/default',
        siteUrl: 'https://muratbuffalo.blogspot.com/',
        topicId: topic.id,
        status: 'active',
        trustScore: 0.78,
        scoutMeta: {
          epistemicRole: 'research_frontier',
          rationale: 'Deep paper critiques of distributed systems and formal methods.',
          blindspotCovered: 'Formal verification and TLA+ modeling',
          knownBias: 'Academic systems focus',
          scoutedAt: new Date().toISOString(),
        },
      })

      const nowIso = new Date().toISOString()
      // Ingest 12 distinct realistic items: 10 exact keyword matches + 1 deep adjacent
      // formal-verification post + 1 blatantly off-topic baking post
      const exactTitles = [
        'LSM-tree Compaction Strategies for Write-Heavy Workloads',
        'Raft Consensus Leader Election Under Asymmetric Network Partitions',
        'Jepsen Linearizability Analysis of Distributed Key-Value Stores',
        'Tuning Bloom Filters and SSTable Levels in Embedded LSM Engines',
        'Multi-Paxos Quorum Leases and Clock Drift Safety Proofs',
        'Jepsen Snapshot Isolation Failure Modes in Cloud SQL Databases',
        'Write-Ahead Log Group Commit Optimization in LSM-tree Storage',
        'Viewstamped Replication Revisited Versus Raft Consensus Latency',
        'Leveled vs Tiered Compaction Space Amplification Benchmarks',
        'Byzantine and Crash-Fault Consensus Protocols in Storage Clusters',
      ]
      const exactItems = exactTitles.map((title, idx) => ({
        externalId: `lsm-${idx}`,
        url: `https://db.example.org/post-${idx}`,
        title,
        snippet:
          'Deep dive into LSM-tree storage internals, Raft consensus safety, and Jepsen consistency testing.',
        publishedAt: nowIso,
      }))

      ingestSourceItems(appDb, scoutedBlog, [
        ...exactItems,
        {
          externalId: 'adjacent-tla',
          url: 'https://muratbuffalo.blogspot.com/tla-stardom',
          title: 'TLA+ Formal Specification and Model Checking for Distributed Systems',
          snippet:
            'How formal verification and model checkers catch subtle concurrency and safety bugs in real-world distributed protocols.',
          publishedAt: nowIso,
        },
        {
          externalId: 'offtopic-baking',
          url: 'https://muratbuffalo.blogspot.com/sourdough-recipe',
          title: 'Best Chocolate Chip Cookie and Sourdough Bread Baking Recipes',
          snippet:
            'How to brown butter, chill cookie dough overnight, and bake flaky pastries in a home oven.',
          publishedAt: nowIso,
        },
      ])

      await recomputeAllClusterScores(appDb)
      const visibleTitles = appDb
        .queryClusters({ limit: 30 })
        .map((c) => c.representativeTitle)

      expect(visibleTitles).toContain(
        'TLA+ Formal Specification and Model Checking for Distributed Systems'
      )
      expect(visibleTitles).not.toContain(
        'Best Chocolate Chip Cookie and Sourdough Bread Baking Recipes'
      )
    } finally {
      appDb.db.close()
    }
  })

  it('guides users interactively via runTopicCoach and /api/topics/coach with per-request model override', async () => {
    const { runTopicCoach } = await import('../server/pipeline/topicCoach.ts')
    const appDb = new AppDatabase(':memory:')
    const { app, syncEngine } = createServerApp(appDb)
    try {
      // Unconfigured LLM returns clean 400 error on POST /api/topics/coach
      appDb.updateProfile({
        llmConfig: { provider: 'none', model: '', apiKey: '' },
      })
      const uncfgRes = await app.request('/api/topics/coach', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: [{ role: 'user', content: 'I want to follow robotics' }],
        }),
      })
      expect(uncfgRes.status).toBe(400)

      // Configure LLM and exercise multi-turn clarifying -> draft refinement with model override
      appDb.updateProfile({
        llmConfig: {
          provider: 'gemini',
          model: 'gemini-flash-latest',
          apiKey: 'test-key-1234567890',
          webSearchEnabled: true,
        },
      })

      const capturedCalls: Array<{ model: string; webSearch: boolean }> = []

      // Turn 1: vague request -> clarifying questions, draft=null
      const turn1 = await runTopicCoach(
        appDb,
        {
          messages: [{ role: 'user', content: 'I want to follow robotics' }],
          model: 'gemini-helium',
        },
        {
          callLlm: async (cfg) => {
            capturedCalls.push({
              model: cfg.model,
              webSearch: Boolean(cfg.webSearchEnabled),
            })
            return {
              text: JSON.stringify({
                reply: 'Robotics is broad — let us narrow the exact angle.',
                questions: [
                  'Are you focused on control theory / manipulation papers or hardware / ROS engineering?',
                  'What kind of robotics hype do you want filtered out?',
                ],
                readyToSave: false,
                draft: null,
              }),
              usedWebSearch: false,
              model: cfg.model,
              citations: [],
            }
          },
        }
      )

      expect(capturedCalls[0]).toEqual({
        model: 'gemini-helium',
        webSearch: false,
      })
      expect(turn1.questions.length).toBe(2)
      expect(turn1.draft).toBeNull()
      expect(turn1.readyToSave).toBe(false)

      // Turn 2: concrete answer -> structured draft topic + anti-interests + scout steering hint
      const turn2 = await runTopicCoach(
        appDb,
        {
          messages: [
            { role: 'user', content: 'I want to follow robotics' },
            { role: 'assistant', content: turn1.reply },
            {
              role: 'user',
              content:
                'Sim-to-real transfer, model predictive control, and manipulation papers; skip humanoid promo reels.',
            },
          ],
          model: 'gemini-helium',
        },
        {
          callLlm: async (cfg) => ({
            text: JSON.stringify({
              reply: 'Here is a focused research topic profile ready for Source Scout.',
              questions: [],
              readyToSave: true,
              draft: {
                topics: [
                  {
                    name: 'Robotics Control & Manipulation',
                    description:
                      'Model predictive control, sim-to-real policy transfer, dexterous manipulation, and whole-body state estimation in physical robots.',
                    keywords: [
                      'model predictive control',
                      'sim-to-real transfer',
                      'dexterous manipulation',
                    ],
                    lens: 'researcher',
                    weight: 1.1,
                    rationale:
                      'Pairs concrete control/manipulation terminology with researcher lens.',
                  },
                ],
                suggestedAntiInterests: [
                  'humanoid promo reels without papers',
                  'sci-fi robot hype',
                ],
                scoutSteeringHint:
                  'Prioritize robotics lab blogs, control-theory practitioners, and skeptical sim-to-real critiques.',
              },
            }),
            usedWebSearch: false,
            model: cfg.model,
            citations: [],
          }),
        }
      )

      expect(turn2.readyToSave).toBe(true)
      expect(turn2.draft?.topics).toHaveLength(1)
      expect(turn2.draft?.topics[0].lens).toBe('researcher')
      expect(turn2.draft?.topics[0].keywords).toContain('sim-to-real transfer')
      expect(turn2.draft?.suggestedAntiInterests).toContain(
        'humanoid promo reels without papers'
      )
      expect(turn2.draft?.scoutSteeringHint).toContain('robotics lab blogs')
    } finally {
      syncEngine.stop()
      appDb.db.close()
    }
  })

  it('prevents non-tech discovery catalog leakage, topic-weight mis-attribution, and domain-noun anti-interest false gating', async () => {
    const { runAutonomousDiscovery } = await import('../server/pipeline/discovery.ts')
    const appDb = new AppDatabase(':memory:')
    try {
      for (const s of appDb.listSources()) appDb.deleteSource(s.id)
      for (const t of appDb.listTopics()) appDb.deleteTopic(t.id)
      appDb.updateProfile({
        antiInterestsText:
          'Doomsday earthquake prediction pseudoscience, viral disaster footage clickbait',
        mutedTerms: ['memecoin'],
        llmConfig: { provider: 'none', model: '', apiKey: '' },
      })

      const seisTopic = appDb.upsertTopic({
        name: 'Seismology & Earthquake Fault Mechanics',
        description:
          'Crustal deformation, subduction fault rupture inversion, aftershock sequences, and seismic hazard science.',
        keywords: [
          'InSAR crustal deformation',
          'subduction slow slip',
          'fault rupture inversion',
          'aftershock sequence',
        ],
        lens: 'balanced',
        weight: 1.3,
        enabled: true,
      })
      const lingTopic = appDb.upsertTopic({
        name: 'Historical Linguistics & Epigraphy',
        description:
          'Comparative philology, epigraphic inscriptions, phonological reconstruction, and manuscript paleography.',
        keywords: [
          'epigraphic inscriptions',
          'comparative philology',
          'sound change',
          'papyrology',
        ],
        lens: 'researcher',
        weight: 0.75,
        enabled: true,
      })

      // 1. runAutonomousDiscovery CHANNEL 1 must NOT inject unrelated tech blogs (Cloudflare/BAIR/Interconnects)
      await runAutonomousDiscovery(appDb, { maxNew: 6 })
      const discoveredNames = appDb
        .listSources()
        .filter((s) => s.status !== 'muted')
        .map((s) => s.name)
      expect(discoveredNames).not.toContain('Cloudflare Engineering Blog')
      expect(discoveredNames).not.toContain('BAIR Blog (UC Berkeley AI)')
      expect(discoveredNames).not.toContain('Interconnects (Nathan Lambert)')

      // 2. Curated specialist blog posts with domain-noun overlap ("earthquake") must NOT be false-gated,
      //    and a lower-weight topic's curated source must stay attributed to its own topic
      const quakeBlog = appDb.upsertSource({
        connectorType: 'rss',
        name: 'Earthquake Insights',
        urlOrQuery: 'https://earthquakeinsights.example.org/feed',
        siteUrl: 'https://earthquakeinsights.example.org',
        topicId: seisTopic.id,
        status: 'active',
        trustScore: 0.85,
        scoutMeta: {
          epistemicRole: 'primary_practitioner',
          rationale: 'Seismologist field analyses',
          blindspotCovered: 'Rapid post-quake rupture mechanics',
          knownBias: 'Focuses on felt earthquakes',
          scoutedAt: new Date().toISOString(),
        },
      })
      const epigraphyBlog = appDb.upsertSource({
        connectorType: 'rss',
        name: 'Papyrology & Epigraphy Notes',
        urlOrQuery: 'https://epigraphy.example.org/feed',
        siteUrl: 'https://epigraphy.example.org',
        topicId: lingTopic.id,
        status: 'active',
        trustScore: 0.85,
        scoutMeta: {
          epistemicRole: 'research_frontier',
          rationale: 'Primary epigraphic edition commentary',
          blindspotCovered: 'Ancient Mediterranean inscriptions',
          knownBias: 'Academic philology focus',
          scoutedAt: new Date().toISOString(),
        },
      })

      const nowIso = new Date().toISOString()
      const slowCadenceIso = new Date(
        Date.now() - 170 * 24 * 3600 * 1000
      ).toISOString()
      ingestSourceItems(appDb, quakeBlog, [
        {
          externalId: 'eq-1',
          url: 'https://earthquakeinsights.example.org/lax-m5',
          title: 'M5 earthquake shakes Los Angeles basin along blind thrust fault',
          snippet:
            'Focal mechanism and crustal deformation data analysis of the M5.0 earthquake and aftershock sequence near Los Angeles.',
          publishedAt: nowIso,
        },
        {
          externalId: 'eq-2',
          url: 'https://earthquakeinsights.example.org/insar-slip',
          title: 'InSAR observations of slow slip along the Cascadia subduction interface',
          snippet:
            'Geodetic fault rupture inversion reveals transient aseismic slip patches along the subduction megathrust.',
          publishedAt: slowCadenceIso,
        },
      ])
      ingestSourceItems(appDb, epigraphyBlog, [
        {
          externalId: 'ep-1',
          url: 'https://epigraphy.example.org/inscription-1',
          title: 'New reading of a fragmentary Hellenistic decree on stone',
          snippet:
            'Comparative philology and epigraphic letter-form analysis clarify orthographic variation in second-century BCE Greek.',
          publishedAt: nowIso,
        },
      ])

      // Verify "without data" / "without papers" never turn single nouns into global mute terms
      const { extractNegativePhrases } = await import('../server/pipeline/ranker.ts')
      const negPhrases = extractNegativePhrases(
        'plastic-ban activist slogans without data, humanoid promo reels without papers, celebrity gossip',
        ['memecoin']
      )
      expect(negPhrases).not.toContain('data')
      expect(negPhrases).not.toContain('papers')
      expect(negPhrases).toContain('memecoin')
      expect(negPhrases).toContain('celebrity gossip')

      await recomputeAllClusterScores(appDb)
      const visible = appDb.queryClusters({ limit: 20 })
      const laxCard = visible.find((c) => c.representativeTitle.includes('M5 earthquake'))
      const slowCard = visible.find((c) => c.representativeTitle.includes('Cascadia subduction'))
      const epiCard = visible.find((c) => c.representativeTitle.includes('Hellenistic decree'))

      expect(laxCard).toBeDefined()
      expect(laxCard?.primaryTopicId).toBe(seisTopic.id)
      expect(slowCard).toBeDefined()
      expect(epiCard).toBeDefined()
      expect(epiCard?.primaryTopicId).toBe(lingTopic.id)
    } finally {
      appDb.db.close()
    }
  })

  it('prevents same-source recurring series from collapsing into duplicate clusters and keeps slow-cadence topics represented in multi-topic streams', async () => {
    const appDb = new AppDatabase(':memory:')
    const { app, syncEngine } = createServerApp(appDb)
    try {
      for (const s of appDb.listSources()) appDb.deleteSource(s.id)
      for (const t of appDb.listTopics()) appDb.deleteTopic(t.id)

      const agTopic = appDb.upsertTopic({
        name: 'Agricultural Commodity Markets',
        description: 'Grain basis maps, USDA balance sheets, and futures spreads.',
        keywords: ['grain basis', 'USDA WASDE', 'futures spread'],
        lens: 'balanced',
        weight: 1.15,
        enabled: true,
      })
      const artTopic = appDb.upsertTopic({
        name: 'Museum Conservation Science',
        description: 'Pigment spectroscopy, varnish chemistry, and heritage materials.',
        keywords: ['pigment spectroscopy', 'varnish chemistry', 'heritage conservation'],
        lens: 'balanced',
        weight: 0.75,
        enabled: true,
      })

      const agSrc = appDb.upsertSource({
        connectorType: 'rss',
        name: 'AgManager.info',
        urlOrQuery: 'https://agmanager.example.org/rss.xml',
        siteUrl: 'https://agmanager.example.org',
        topicId: agTopic.id,
        status: 'active',
        trustScore: 0.8,
      })
      const artSrc = appDb.upsertSource({
        connectorType: 'rss',
        name: 'Studies in Conservation',
        urlOrQuery: 'https://conservation.example.org/rss.xml',
        siteUrl: 'https://conservation.example.org',
        topicId: artTopic.id,
        status: 'active',
        trustScore: 0.8,
      })

      const nowMs = Date.now()
      const daysAgo = (d: number) => new Date(nowMs - d * 24 * 3600 * 1000).toISOString()

      // 1. Recurring weekly series from the SAME source must stay distinct clusters (never merge into 4x duplicate badges)
      ingestSourceItems(appDb, agSrc, [
        {
          externalId: 'bm-1',
          url: 'https://agmanager.example.org/basis-maps-nov-25',
          title: 'Basis Maps - November 25, 2026',
          snippet: 'Weekly regional corn and soybean grain basis maps across Kansas elevators.',
          publishedAt: daysAgo(1),
        },
        {
          externalId: 'bm-2',
          url: 'https://agmanager.example.org/basis-maps-dec-02',
          title: 'Basis Maps - December 2, 2026',
          snippet: 'Weekly regional corn and soybean grain basis maps across Kansas elevators.',
          publishedAt: daysAgo(2),
        },
        {
          externalId: 'bm-3',
          url: 'https://agmanager.example.org/basis-maps-dec-09',
          title: 'Basis Maps - December 9, 2026',
          snippet: 'Weekly regional corn and soybean grain basis maps across Kansas elevators.',
          publishedAt: daysAgo(3),
        },
      ])

      const agClusters = appDb.queryClusters({ includeGated: true })
      expect(agClusters).toHaveLength(3)
      for (const c of agClusters) {
        expect(c.sourceCount).toBe(1)
        expect(c.sources).toHaveLength(1)
      }

      // 2. Slow-cadence topic (30-45d old monthly journal) must still surface in unfiltered multi-topic /api/stream
      ingestSourceItems(appDb, artSrc, [
        {
          externalId: 'art-1',
          url: 'https://conservation.example.org/xrf-pigments',
          title: 'Macro-XRF and Raman Pigment Spectroscopy of 17th-Century Dutch Oil Paintings',
          snippet: 'Non-invasive pigment spectroscopy identifies lead-tin yellow and smalt degradation in heritage conservation.',
          publishedAt: daysAgo(32),
        },
        {
          externalId: 'art-2',
          url: 'https://conservation.example.org/varnish-oxidation',
          title: 'Natural Resin Varnish Chemistry and Photo-Oxidation Kinetics in Museum Galleries',
          snippet: 'FTIR analysis of dammar and mastic varnish chemistry under controlled museum microclimates.',
          publishedAt: daysAgo(38),
        },
        {
          externalId: 'art-3',
          url: 'https://conservation.example.org/iron-gall-ink',
          title: 'Iron-Gall Ink Corrosion Mitigation on Historical Parchment Manuscripts',
          snippet: 'Heritage conservation study of calcium phytate treatments for manuscript preservation.',
          publishedAt: daysAgo(42),
        },
      ])

      await recomputeAllClusterScores(appDb)
      const res = await app.request('/api/stream?limit=10')
      expect(res.status).toBe(200)
      const json = (await res.json()) as { clusters: StoryCluster[] }
      const artVisible = json.clusters.filter((c) => c.primaryTopicId === artTopic.id)
      expect(artVisible.length).toBeGreaterThanOrEqual(1)
    } finally {
      syncEngine.stop()
      appDb.db.close()
    }
  }, 15000)

  it('preserves raw GitHub stars, selects ArXiv cs.CV/cs.RO, migrates legacy cosine adaptive_threshold to z-offset, and enforces unified TOPIC_WEIGHT bounds', async () => {
    // 1. GitHub raw star count must not be distorted by legacy * 5 heuristic
    const ghSignals = extractClusterSignals(
      [
        {
          connectorType: 'github',
          sourceName: 'GitHub Trending',
          scorePoints: 1420,
          commentCount: 38,
          rawMetaJson: JSON.stringify({
            signalKind: 'practitioner_adoption',
            contentKind: 'release',
            githubStars: 1420,
          }),
        },
      ],
      1
    )
    expect(ghSignals.githubStars).toBe(1420)

    const ghFallbackSignals = extractClusterSignals(
      [
        {
          connectorType: 'github',
          sourceName: 'GitHub Trending',
          scorePoints: 850,
          commentCount: 12,
          rawMetaJson: null,
        },
      ],
      1
    )
    expect(ghFallbackSignals.githubStars).toBe(850)

    // 2. Vision & robotics AI topics must actually receive cs.CV and cs.RO (previously unreachable after slice(0, 3))
    const visionCompiled = compileTopicIntent({
      id: 't-vision',
      name: 'Multimodal Vision & Embodied Robotics',
      description: 'Diffusion vision-language models and robotic manipulation policies.',
      keywords: ['diffusion', 'robotics'],
      weight: 1,
      adaptiveThreshold: 0,
      color: null,
      lens: 'researcher',
      enabled: true,
      createdAt: new Date().toISOString(),
    })
    expect(visionCompiled.arxivCategories).toContain('cs.CV')
    expect(visionCompiled.arxivCategories).toContain('cs.RO')

    // 3. Legacy SQLite DB with cosine adaptive_threshold (0.34 default, 0.44 user-tightened) must migrate cleanly to z-offset
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wirecut-mig-'))
    const dbPath = path.join(tmpDir, 'wirecut.sqlite')
    try {
      const db1 = new AppDatabase(dbPath)
      const tDefault = db1.upsertTopic({
        name: 'Default Gate Topic',
        description: 'Topic starting at legacy cosine default.',
        enabled: true,
      })
      const tTight = db1.upsertTopic({
        name: 'Tightened Gate Topic',
        description: 'Topic with user-tightened legacy cosine gate.',
        enabled: true,
      })
      // Simulate a pre-migration database state
      db1.db.prepare("DELETE FROM schema_meta WHERE key = 'adaptive_threshold_z_v1'").run()
      db1.db.prepare('UPDATE topics SET adaptive_threshold = 0.34 WHERE id = ?').run(tDefault.id)
      db1.db.prepare('UPDATE topics SET adaptive_threshold = 0.44 WHERE id = ?').run(tTight.id)
      db1.db.close()

      const db2 = new AppDatabase(dbPath)
      try {
        const migratedTopics = db2.listTopics()
        const mDefault = migratedTopics.find((t) => t.id === tDefault.id)!
        const mTight = migratedTopics.find((t) => t.id === tTight.id)!
        expect(mDefault.adaptiveThreshold).toBe(0)
        expect(mTight.adaptiveThreshold).toBeCloseTo(0.5, 3)

        // 4. Unified TOPIC_WEIGHT bounds [0.5, 2.0] enforced identically by API Zod and DB SQL
        const { app, syncEngine } = createServerApp(db2)
        try {
          const badRes = await app.request('/api/topics', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: 'Overweight Topic',
              description: 'Should be rejected above max weight 2.0',
              weight: 2.8,
            }),
          })
          expect(badRes.status).toBe(400)
        } finally {
          syncEngine.stop()
        }
      } finally {
        db2.db.close()
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('keeps Cross-Encoder cache keys and staleness horizons identical between background pass and ranker for scouted aggregators', async () => {
    const appDb = new AppDatabase(':memory:')
    for (const t of appDb.listTopics()) appDb.deleteTopic(t.id)

    const topic = appDb.upsertTopic({
      name: 'AI & LLM Research',
      description: 'Generalization theory and recursive self-improvement in language models.',
      keywords: ['Generalization', 'RSI'],
      lens: 'researcher',
      enabled: true,
    })

    // Pinned & scouted aggregator source (NOT rss/bluesky): must NOT be treated as has_curated_source,
    // and must share the same 180-day research/scouted staleness window in both passes.
    const scoutedHn = appDb.upsertSource({
      connectorType: 'hackernews',
      name: 'Scouted HN Generalization Stream',
      urlOrQuery: 'hn-topic:generalization',
      siteUrl: 'https://news.ycombinator.com',
      topicId: topic.id,
      status: 'pinned',
      scoutMeta: {
        epistemicRole: 'research_frontier',
        rationale: 'Targeted HN discussions on generalization theory',
        blindspotCovered: 'Empirical critiques',
        knownBias: 'Practitioner skew',
        scoutedAt: new Date().toISOString(),
      },
    })

    const daysAgoIso = (days: number) =>
      new Date(Date.now() - days * 24 * 3600 * 1000).toISOString()

    ingestSourceItems(appDb, scoutedHn, [
      {
        externalId: 'hn-ce-fresh',
        url: 'https://example.org/generalization-grokking-2026',
        title: 'Out-of-distribution generalization and grokking bounds in deep transformers',
        snippet:
          'Theoretical and empirical study of generalization bounds and phase transitions in neural networks.',
        publishedAt: daysAgoIso(3),
        scorePoints: 180,
        commentCount: 64,
      },
      {
        externalId: 'hn-ce-120d',
        url: 'https://example.org/rsi-verification-120d',
        title: 'Recursive self-improvement stability under formal verifier feedback',
        snippet:
          'Analysis of iterative self-improvement loops and generalization drift across verifier generations.',
        publishedAt: daysAgoIso(120),
        scorePoints: 210,
        commentCount: 72,
      },
      {
        externalId: 'hn-ce-anchor',
        url: 'https://example.org/generalization-scaling-anchor',
        title: 'Empirical scaling laws for compositional generalization in neural networks',
        snippet:
          'Systematic evaluation of out-of-distribution generalization across transformer architectures.',
        publishedAt: daysAgoIso(10),
        scorePoints: 140,
        commentCount: 42,
      },
      {
        externalId: 'hn-ce-anchor-2',
        url: 'https://example.org/rsi-benchmark-anchor',
        title: 'Evaluating recursive self-improvement on formal theorem proving benchmarks',
        snippet:
          'Controlled experiments measuring self-improvement gains and generalization limits in proof synthesis.',
        publishedAt: daysAgoIso(20),
        scorePoints: 130,
        commentCount: 38,
      },
    ])

    await recomputeAllClusterScores(appDb)
    const firstPass = await runCrossEncoderBackgroundPass(appDb, 20)
    expect(firstPass.scoredPairs).toBe(4)

    const allClusters = appDb.queryClusters({ includeGated: true })
    expect(allClusters).toHaveLength(4)

    // Second pass must hit cache for all four items (0 newly scored pairs)
    const secondPass = await runCrossEncoderBackgroundPass(appDb, 20)
    expect(secondPass.scoredPairs).toBe(0)

    // Prove recomputeAllClusterScores computes the EXACT same content_hash as runCrossEncoderBackgroundPass:
    // holding the other two clusters at 0.50 and flipping each target's cached prob from 0.05 -> 0.95
    // on the existing hash row must directly shift its tier1_score.
    const freshCluster = allClusters.find((c) =>
      c.canonicalUrl.includes('generalization-grokking-2026')
    )!
    const agedCluster = allClusters.find((c) =>
      c.canonicalUrl.includes('rsi-verification-120d')
    )!

    const measureWithProb = async (clusterId: string, prob: number) => {
      appDb.db
        .prepare('UPDATE cross_encoder_scores SET prob = ? WHERE topic_id = ?')
        .run(0.5, topic.id)
      appDb.db
        .prepare(
          'UPDATE cross_encoder_scores SET prob = ? WHERE topic_id = ? AND cluster_id = ?'
        )
        .run(prob, topic.id, clusterId)
      await recomputeAllClusterScores(appDb)
      return appDb.getClusterById(clusterId)!.tier1Score
    }

    const freshLow = await measureWithProb(freshCluster.id, 0.05)
    const freshHigh = await measureWithProb(freshCluster.id, 0.95)
    const agedLow = await measureWithProb(agedCluster.id, 0.05)
    const agedHigh = await measureWithProb(agedCluster.id, 0.95)

    expect(freshHigh).toBeGreaterThan(freshLow)
    expect(agedHigh).toBeGreaterThan(agedLow)
    appDb.db.close()
  }, 15000)

  it('preserves existing topic keywords on partial updates, normalizes deep ArXiv queries, attributes community badges atomically, and enforces contentMix when diversity mode is off', async () => {
    const { normalizeDeepArxivQuery } = await import(
      '../server/pipeline/deepFetch.ts'
    )
    const { extractClusterSignals } = await import(
      '../server/pipeline/signals.ts'
    )
    const { diversifyClusters } = await import(
      '../server/pipeline/diversifier.ts'
    )
    const { buildWebSearchRequest, callLlmWithWebSearch } = await import(
      '../server/llm/adapter.ts'
    )

    // 1. upsertTopic preserves existing keywords when keywords is omitted (e.g. lens/pause/contentMix update)
    const appDb = new AppDatabase(':memory:')
    const created = appDb.upsertTopic({
      name: 'Formal Verification',
      description: 'Interactive theorem provers and proof assistants.',
      keywords: ['Lean4', 'Coq', 'SMT'],
      lens: 'researcher',
      enabled: true,
    })
    const updated = appDb.upsertTopic({
      id: created.id,
      name: created.name,
      description: created.description,
      lens: 'balanced',
      enabled: false,
    })
    expect(updated.keywords).toEqual(['Lean4', 'Coq', 'SMT'])
    expect(updated.lens).toBe('balanced')
    expect(updated.enabled).toBe(false)
    appDb.db.close()

    // 2. normalizeDeepArxivQuery strips arxiv-vetted: prefix and expands pure comma category lists
    expect(normalizeDeepArxivQuery('arxiv-vetted:(cat:cs.LG) AND ti:"grokking"')).toBe(
      '(cat:cs.LG) AND ti:"grokking"'
    )
    expect(normalizeDeepArxivQuery('cs.LG,cs.AI,cs.CL')).toBe(
      'cat:cs.LG OR cat:cs.AI OR cat:cs.CL'
    )
    expect(normalizeDeepArxivQuery('arxiv-vetted:cs.PL, cs.LO')).toBe(
      'cat:cs.PL OR cat:cs.LO'
    )

    // 3. OpenRouter :online suffix is stripped when webSearchEnabled === false
    const orNoSearch = buildWebSearchRequest(
      {
        provider: 'openrouter',
        apiKey: 'sk-or-test-key-123456',
        model: 'openai/gpt-4o-mini:online',
        webSearchEnabled: false,
      },
      'sys',
      'usr'
    )
    expect(orNoSearch.usedWebSearch).toBe(false)
    expect(orNoSearch.model).toBe('openai/gpt-4o-mini')
    expect((orNoSearch.body as { model: string }).model).toBe('openai/gpt-4o-mini')

    // 4. OpenAI Responses API accumulates all text chunks when top-level output_text is absent
    const originalFetch = globalThis.fetch
    try {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            output: [
              {
                content: [
                  { text: '{"part":1,' },
                  { text: '"part2":true}' },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as typeof fetch
      const resp = await callLlmWithWebSearch(
        {
          provider: 'openai',
          apiKey: 'sk-test-openai-key-123456',
          model: 'gpt-4o-mini',
          webSearchEnabled: true,
        },
        'system',
        'user'
      )
      expect(resp.text).toBe('{"part":1,"part2":true}')
    } finally {
      globalThis.fetch = originalFetch
    }

    // 5. extractClusterSignals attributes community points, comments, and source label atomically
    const signals = extractClusterSignals(
      [
        {
          connectorType: 'reddit',
          sourceName: 'r/MachineLearning',
          scorePoints: 15,
          commentCount: 3,
          rawMetaJson: JSON.stringify({ signalKind: 'generalist_discussion' }),
        },
        {
          connectorType: 'hackernews',
          sourceName: 'Hacker News',
          scorePoints: 260,
          commentCount: 84,
          rawMetaJson: JSON.stringify({ signalKind: 'generalist_discussion' }),
        },
      ],
      2
    )
    expect(signals.communitySourceLabel).toBe('HN')
    expect(signals.communityPoints).toBe(260)
    expect(signals.communityComments).toBe(84)

    // 6. diversifyClusters still enforces custom topicContentMixes when mode === 'off' and explorationMode === 'off'
    const nowIso = new Date().toISOString()
    const makeCluster = (
      id: string,
      contentKind: 'paper' | 'essay',
      finalScore: number
    ) => ({
      id,
      canonicalUrl: `https://example.org/${id}`,
      representativeTitle: `Story ${id}`,
      snippet: 'Technical analysis of systems.',
      author: null,
      publishedAt: nowIso,
      primaryTopicId: 'topic-mix',
      primaryTopicName: 'Systems',
      contentKind,
      sourceCount: 1,
      discussionPoints: 0,
      commentCount: 0,
      tier1Score: finalScore,
      finalScore,
      semanticScore: 0.8,
      isGated: false,
      staged: false,
      firstSeenAt: nowIso,
      summaryTakeaway: null,
      whyItMatters: null,
      scoreBreakdown: {
        semanticRelevance: 0.8,
        antiInterestPenalty: 0,
        corroborationBonus: 0,
        communitySignal: 0,
        sourceTrust: 0.7,
        freshness: 0.9,
        feedbackAdjustment: 0,
        matchedTopic: 'Systems',
      },
      readAt: null,
      savedAt: null,
      feedback: 0 as const,
      sources: [
        {
          itemId: `item-${id}`,
          sourceId: `src-${id}`,
          sourceName: `Source ${id}`,
          connectorType: 'rss' as const,
          sourceStatus: 'active' as const,
          url: `https://example.org/${id}`,
          commentsUrl: null,
          scorePoints: 0,
          commentCount: 0,
        },
      ],
    })

    const candidates = [
      makeCluster('p1', 'paper', 95),
      makeCluster('p2', 'paper', 92),
      makeCluster('p3', 'paper', 90),
      makeCluster('p4', 'paper', 88),
      makeCluster('e1', 'essay', 85),
      makeCluster('p5', 'paper', 70),
    ]
    const mixed = diversifyClusters(candidates, new Map(), {
      limit: 4,
      mode: 'off',
      explorationMode: 'off',
      topicContentMixes: new Map([
        [
          'topic-mix',
          {
            primaryKind: 'paper',
            primaryShare: 0.6,
            enabledKinds: ['paper', 'essay'],
          },
        ],
      ]),
    })
    expect(mixed.map((c) => c.id)).toContain('e1')
    expect(mixed).toHaveLength(4)
  })

  it('guards deleted-source ingestion, blocks javascript: links, strips XML control chars, and enforces trustProxy on client IP', () => {
    const appDb = new AppDatabase(':memory:')
    const topic = appDb.upsertTopic({
      name: 'Distributed Databases',
      description:
        'LSM trees, Raft consensus, SQLite internals, MVCC, crash recovery',
      enabled: true,
    })

    // Comma-separated phrases preserve multi-word technical terms (no standalone noisy "trees")
    const phrases = extractKeywordsFromText(
      'Distributed Databases, LSM trees, Raft consensus, SQLite internals, MVCC, crash recovery'
    )
    expect(phrases).toContain('lsm trees')
    expect(phrases).toContain('raft consensus')
    expect(phrases).not.toContain('trees')

    const compiled = compileTopicIntent(topic)
    expect(
      compiled.synthesizedSources.some((s) =>
        s.name.toLowerCase().includes('hn search: trees')
      )
    ).toBe(false)

    // RSS parser blocks javascript: XSS links and avoids collapsing linkless entries to feedUrl
    const unsafeFeed = `<?xml version="1.0" encoding="utf-8"?>
      <rss version="2.0"><channel><title>Test</title>
        <item><title>XSS Link</title><link>javascript:alert(1)</link><description>Bad</description></item>
        <item><title>No Link Entry</title><description>Missing link</description></item>
        <item><title>Good Entry</title><link>https://example.org/good-post</link><description>Valid</description></item>
      </channel></rss>`
    const parsed = parseFeedPayload(unsafeFeed, 'https://example.org/feed.xml')
    expect(parsed.items).toHaveLength(1)
    expect(parsed.items[0].url).toBe('https://example.org/good-post')

    const src = appDb.upsertSource({
      connectorType: 'rss',
      name: 'Temp Blog',
      urlOrQuery: 'https://example.org/temp.xml',
      siteUrl: 'https://example.org',
      topicId: topic.id,
      status: 'active',
    })

    // Clusterer blocks non-http(s) URLs and safely ignores items when source was deleted mid-fetch
    const blockedRes = ingestSourceItems(appDb, src, [
      {
        externalId: 'xss-1',
        url: 'javascript:alert(1)',
        title: 'Bad URL',
        snippet: 'Should be dropped',
        publishedAt: new Date().toISOString(),
        scorePoints: 0,
        commentCount: 0,
      },
    ])
    expect(blockedRes.insertedItems).toBe(0)

    appDb.deleteSource(src.id)
    const deletedRes = ingestSourceItems(appDb, src, [
      {
        externalId: 'late-1',
        url: 'https://example.org/late-item',
        title: 'Arrived After Delete',
        snippet: 'Should cleanly no-op instead of throwing FK error',
        publishedAt: new Date().toISOString(),
        scorePoints: 0,
        commentCount: 0,
      },
    ])
    expect(deletedRes).toEqual({ insertedItems: 0, affectedClusterIds: [] })

    // XML 1.0 control characters are stripped cleanly from RSS and OPML output
    const dirtyTitle = 'Clean\u0000Title\u0008With\u001FControls'
    const rssXml = buildCuratedRssXml(
      [
        {
          id: 'c1',
          canonicalUrl: 'https://example.org/c1',
          representativeTitle: dirtyTitle,
          author: null,
          snippet: 'Body\u0007text',
          summaryTakeaway: null,
          whyItMatters: null,
          primaryTopicId: topic.id,
          primaryTopicName: topic.name,
          semanticScore: 0.9,
          isGated: false,
          staged: false,
          tier1Score: 1,
          finalScore: 1,
          sourceCount: 1,
          discussionPoints: 0,
          commentCount: 0,
          firstSeenAt: new Date().toISOString(),
          publishedAt: new Date().toISOString(),
          readAt: null,
          savedAt: null,
          feedback: 0,
          sources: [],
        },
      ],
      'http://localhost:3847'
    )
    expect(rssXml).toContain('CleanTitleWithControls')
    expect(rssXml).not.toContain('\u0000')
    expect(rssXml).not.toContain('\u001F')

    const opmlXml = buildOpmlXml(
      [
        {
          ...src,
          name: dirtyTitle,
          status: 'active',
        },
      ],
      [topic]
    )
    expect(opmlXml).toContain('CleanTitleWithControls')
    expect(opmlXml).not.toContain('\u0000')

    // extractClientIp ignores spoofed X-Forwarded-For unless trustProxy is true, and uses rightmost proxy-appended IP
    expect(
      extractClientIp({
        xForwardedFor: '1.2.3.4',
        remoteAddress: '10.0.0.5',
      })
    ).toBe('10.0.0.5')
    expect(
      extractClientIp({
        xForwardedFor: '9.9.9.9, 203.0.113.9',
        remoteAddress: '10.0.0.5',
        trustProxy: true,
      })
    ).toBe('203.0.113.9')

    // Direct OpenAI & Gemini embedding providers resolve to their own base URLs
    const directOpenAi = resolveEffectiveEmbeddingConfig({
      provider: 'openai',
      model: 'text-embedding-3-small',
      apiKey: 'sk-proj-direct-openai',
    })
    expect(directOpenAi.baseUrl).toBe('https://api.openai.com/v1')

    const directGemini = resolveEffectiveEmbeddingConfig({
      provider: 'gemini',
      model: 'text-embedding-004',
      apiKey: 'AIza-test-key',
    })
    expect(directGemini.baseUrl).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai'
    )
  })

  it('preserves saved bookmarks after source mute, supports C++/Unicode search safely, deduplicates source stats, and avoids multi-topic contentMix starvation', () => {
    const appDb = new AppDatabase(':memory:')
    const topicA = appDb.upsertTopic({
      name: 'Systems & Languages',
      description: 'C++ compilers, mémoire safety, Rust kernels',
      enabled: true,
    })
    const topicB = appDb.upsertTopic({
      name: 'AI Research',
      description: 'Transformer generalization papers',
      enabled: true,
    })
    const src = appDb.upsertSource({
      connectorType: 'rss',
      name: 'Compilers Blog',
      urlOrQuery: 'https://compilers.example.org/rss.xml',
      siteUrl: 'https://compilers.example.org',
      topicId: topicA.id,
      status: 'active',
    })

    const nowIso = new Date().toISOString()
    ingestSourceItems(appDb, src, [
      {
        externalId: 'cpp-1',
        url: 'https://compilers.example.org/cpp26',
        title: 'Modern C++ Memory Model and Mémoire Allocation',
        snippet: 'Deep dive into C++ lock-free atomics and mémoire safety.',
        publishedAt: nowIso,
        scorePoints: 10,
        commentCount: 2,
      },
    ])

    const allBefore = appDb.queryClusters({ includeGated: true })
    expect(allBefore).toHaveLength(1)
    const cluster = allBefore[0]

    // Unicode FTS query preserves accented words; C++ falls back to safe substring match; ??? stays empty
    expect(buildSafeFtsMatchQuery('mémoire')).toContain('mémoire*')
    const cppHits = appDb.queryClusters({ searchQuery: 'C++' })
    expect(cppHits.map((c) => c.id)).toContain(cluster.id)
    const unicodeHits = appDb.queryClusters({ searchQuery: 'mémoire' })
    expect(unicodeHits.map((c) => c.id)).toContain(cluster.id)
    expect(appDb.queryClusters({ searchQuery: '???' })).toHaveLength(0)

    // Bookmark the cluster, then mute its only source -> saved story & badges remain visible in Bookmarks!
    appDb.recordClusterInteraction(cluster.id, { toggleSaved: true })
    appDb.updateSourceStatus(src.id, 'muted')
    expect(appDb.queryClusters({ savedOnly: false })).toHaveLength(0)
    const saved = appDb.queryClusters({ savedOnly: true, includeGated: true })
    expect(saved).toHaveLength(1)
    expect(saved[0].id).toBe(cluster.id)
    expect(saved[0].sources).toHaveLength(1)

    // Unmute and test duplicate-source stats dedup (insert a second item from same source into same cluster)
    appDb.updateSourceStatus(src.id, 'active')
    appDb.db
      .prepare(
        `INSERT INTO items (id, cluster_id, source_id, external_id, url, canonical_url, title, snippet, published_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'dup-item-same-source',
        cluster.id,
        src.id,
        'cpp-1-dup',
        'https://compilers.example.org/cpp26?v=2',
        cluster.canonicalUrl,
        cluster.representativeTitle,
        cluster.snippet,
        nowIso
      )
    const beforeUpvotes = appDb.getSourceById(src.id)!.stats.upvotes
    appDb.recordClusterInteraction(cluster.id, { feedback: 1 })
    const afterUpvotes = appDb.getSourceById(src.id)!.stats.upvotes
    expect(afterUpvotes - beforeUpvotes).toBe(1)

    // Multi-topic "All" stream: single-topic contentMix must NOT starve another topic
    const mk = (
      id: string,
      topicId: string,
      contentKind: StoryCluster['contentKind'],
      score: number
    ): StoryCluster => ({
      id,
      canonicalUrl: `https://example.org/${id}`,
      representativeTitle: `Story ${id}`,
      author: null,
      snippet: 'Summary',
      summaryTakeaway: null,
      whyItMatters: null,
      primaryTopicId: topicId,
      primaryTopicName: topicId === topicA.id ? topicA.name : topicB.name,
      contentKind,
      semanticScore: 0.8,
      isGated: false,
      staged: false,
      tier1Score: score,
      finalScore: score,
      sourceCount: 1,
      discussionPoints: 0,
      commentCount: 0,
      firstSeenAt: nowIso,
      publishedAt: nowIso,
      readAt: null,
      savedAt: null,
      feedback: 0,
      sources: [
        {
          itemId: `i-${id}`,
          sourceId: `s-${id}`,
          sourceName: `Src ${id}`,
          connectorType: 'rss',
          sourceStatus: 'active',
          url: `https://example.org/${id}`,
          commentsUrl: null,
          scorePoints: 0,
          commentCount: 0,
        },
      ],
    })

    const multiPool = [
      mk('a1', topicA.id, 'paper', 99),
      mk('a2', topicA.id, 'paper', 98),
      mk('a3', topicA.id, 'paper', 97),
      mk('a4', topicA.id, 'essay', 96),
      mk('b1', topicB.id, 'discussion', 90),
      mk('b2', topicB.id, 'release', 89),
    ]
    const allStream = diversifyClusters(multiPool, new Map(), {
      limit: 4,
      mode: 'balanced',
      explorationMode: 'off',
      topicContentMixes: new Map([
        [
          topicA.id,
          {
            primaryKind: 'paper',
            primaryShare: 0.75,
            enabledKinds: ['paper', 'essay'],
          },
        ],
      ]),
    })
    expect(allStream.some((c) => c.primaryTopicId === topicB.id)).toBe(true)

    // ArXiv category detection: dotless archives & dotted subcategories match; lowercase keyword searches do NOT
    expect(isPureArxivCategoryList('quant-ph')).toBe(true)
    expect(isPureArxivCategoryList('cs.DC, physics.soc-ph, q-bio')).toBe(true)
    expect(isPureArxivCategoryList('transformers')).toBe(false)
    expect(isPureArxivCategoryList('robotics')).toBe(false)
    expect(normalizeDeepArxivQuery('quant-ph')).toBe('cat:quant-ph')
    expect(normalizeDeepArxivQuery('transformers')).toBe('transformers')
  })
})


