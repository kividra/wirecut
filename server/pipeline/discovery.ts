import {
  MIN_LEXICAL_TERM_CHARS,
  SOURCE_TRUST,
} from '../../shared/constants.ts'
import type { Source, Topic } from '../../shared/types.ts'
import { discoverFeedsFromUrl, fetchRssSource } from '../connectors/rss.ts'
import { CLEAN_SOURCE_CATALOG, GENERIC_BROAD_TAGS } from '../db/catalog.ts'
import {
  type AppDatabase,
  matchesWholePhrase,
  STOP_WORDS,
} from '../db/database.ts'
import {
  CROSS_ENCODER_ACCEPT_PROB,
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
import { buildTopicEmbeddingText } from './ranker.ts'
import { compileTopicIntent } from './topicCompiler.ts'

const SKIP_LINKGRAPH_HOSTS = new Set([
  'github.com',
  'gist.github.com',
  'arxiv.org',
  'news.ycombinator.com',
  'lobste.rs',
  'reddit.com',
  'old.reddit.com',
  'bsky.app',
  'x.com',
  'twitter.com',
  'youtube.com',
  'youtu.be',
  'wikipedia.org',
  'en.wikipedia.org',
  'archive.is',
  'archive.ph',
  'web.archive.org',
  'docs.google.com',
  'drive.google.com',
  'huggingface.co',
  'medium.com',
  'linkedin.com',
])

const DEFAULT_MAX_NEW_SOURCES = 3
const DEFAULT_MAX_DOMAINS_TO_PROBE = 4
const MAX_ACTIVE_TRIAL_SOURCES = 18
const MIN_CURATED_SOURCES_PER_TOPIC = 3
const CATALOG_SHORTLIST_CAP = 6
const MIN_LINKED_SOURCES_BEFORE_HN_FALLBACK = 3
const MIN_FALLBACK_PHRASE_CHARS = 4
const PROBED_DOMAIN_COOLDOWN_DAYS = 7
const ENDORSED_ARTICLE_SCAN_LIMIT = 12
const ENDORSED_TITLE_PREVIEW_CHARS = 40
const TOP_CLUSTERS_SCAN_LIMIT = 35
const RSS_PROBE_SAMPLE_POSTS = 6
const RSS_PROBE_SNIPPET_CHARS = 200
const RSS_PROBE_TOP_MATCHES = 2

export interface DiscoveryRunResult {
  addedSources: Source[]
  probedDomains: number
  skippedAtCap: boolean
}

export async function runAutonomousDiscovery(
  appDb: AppDatabase,
  opts: {
    staged?: boolean
    maxNew?: number
    maxDomainsToProbe?: number
    ignoreTrialCap?: boolean
  } = {}
): Promise<DiscoveryRunResult> {
  const topics = appDb.listTopics().filter((t) => t.enabled)
  if (topics.length === 0) {
    return { addedSources: [], probedDomains: 0, skippedAtCap: false }
  }

  const maxNew = opts.maxNew ?? DEFAULT_MAX_NEW_SOURCES
  const maxDomainsToProbe =
    opts.maxDomainsToProbe ?? DEFAULT_MAX_DOMAINS_TO_PROBE
  const staged = opts.staged ?? true
  const existingSources = appDb.listSources()
  const activeTrialCount = existingSources.filter(
    (s) => s.status === 'trial'
  ).length

  if (!opts.ignoreTrialCap && activeTrialCount >= MAX_ACTIVE_TRIAL_SOURCES) {
    return { addedSources: [], probedDomains: 0, skippedAtCap: true }
  }

  const profile = appDb.getProfile()
  const effCfg = resolveEffectiveEmbeddingConfig(
    profile.embeddingConfig,
    profile.llmConfig
  )
  let modelId = getEmbeddingModelId(effCfg)

  // Ensure topic embeddings are ready (using identical text + 'query' role as ranker.ts)
  const cachedTopics = appDb.getEmbeddingsMap('topic', modelId)
  const topicVectors = new Map<string, Float32Array>()
  const missingTopics: Array<{ topic: Topic; text: string; hash: string }> = []

  for (const t of topics) {
    const text = buildTopicEmbeddingText(t)
    const h = hashContent(text)
    const hit = cachedTopics.get(t.id)
    if (hit && hit.contentHash === h) {
      topicVectors.set(t.id, hit.vector)
    } else {
      missingTopics.push({ topic: t, text, hash: h })
    }
  }

  let embeddingsAvailable = true
  if (missingTopics.length > 0) {
    try {
      const res = await embedTexts(
        missingTopics.map((m) => m.text),
        profile.embeddingConfig,
        profile.llmConfig,
        'query'
      )
      modelId = res.modelId
      appDb.saveEmbeddingsBatch(
        missingTopics.map((m, i) => ({
          entityType: 'topic',
          entityId: m.topic.id,
          modelId: res.modelId,
          contentHash: m.hash,
          vector: res.vectors[i],
        }))
      )
      missingTopics.forEach((m, i) => topicVectors.set(m.topic.id, res.vectors[i]))
    } catch (err) {
      embeddingsAvailable = false
      console.warn(
        '[Wirecut] Discovery topic embedding unavailable, continuing without semantic catalog matching:',
        err instanceof Error ? err.message : err
      )
    }
  }

  const existingKeys = new Set(
    existingSources.map((s) => `${s.connectorType}::${s.urlOrQuery.toLowerCase()}`)
  )
  const existingHosts = new Set<string>()
  for (const s of existingSources) {
    for (const candidateUrl of [s.siteUrl, s.urlOrQuery]) {
      try {
        existingHosts.add(new URL(candidateUrl).hostname.replace(/^www\./, ''))
      } catch {
        // query string, not a URL
      }
    }
  }

  const addedSources: Source[] = []
  let probedDomains = 0

  // =========================================================================
  // CHANNEL 1: Semantic Catalog Matching (Specificity + Cross-Encoder Verified)
  // =========================================================================
  const topicsNeedingCatalog = topics.filter((t) => {
    const curatedCount = existingSources.filter(
      (s) =>
        s.topicId === t.id &&
        (s.status === 'active' || s.status === 'pinned')
    ).length
    return curatedCount < MIN_CURATED_SOURCES_PER_TOPIC
  })

  const unseenCatalog = CLEAN_SOURCE_CATALOG.filter(
    (entry) =>
      !existingKeys.has(
        `${entry.connectorType}::${entry.urlOrQuery.toLowerCase()}`
      )
  )

  if (
    embeddingsAvailable &&
    topicVectors.size > 0 &&
    topicsNeedingCatalog.length > 0 &&
    unseenCatalog.length > 0 &&
    addedSources.length < maxNew
  ) {
    try {
      const compiledByTopic = new Map(
        topicsNeedingCatalog.map((t) => [t.id, compileTopicIntent(t)])
      )

      const catalogTexts = unseenCatalog.map(
        (c) => `${c.name}. Topics: ${c.tags.join(', ')}`
      )
      const { vectors: catVecs } = await embedTexts(
        catalogTexts,
        profile.embeddingConfig,
        profile.llmConfig
      )

      const shortlist: Array<{
        entry: (typeof CLEAN_SOURCE_CATALOG)[number]
        topic: Topic
        sim: number
        hasSpecificTag: boolean
        docText: string
      }> = []

      for (let i = 0; i < unseenCatalog.length; i += 1) {
        const entry = unseenCatalog[i]
        const vec = catVecs[i]
        if (!vec) continue
        let bestTopic: Topic | null = null
        let bestSim = 0
        let bestSpecificTag = false
        for (const t of topicsNeedingCatalog) {
          const tVec = topicVectors.get(t.id)
          if (!tVec) continue
          const compiled = compiledByTopic.get(t.id)!
          const isNarrowResearch =
            compiled.intent === 'research' && compiled.hasNarrowFocus
          const fullBag = `${t.name} ${t.description} ${t.keywords.join(' ')} ${compiled.expandedTopicText}`
          const hasSpecificTag = entry.tags.some(
            (tag) =>
              !GENERIC_BROAD_TAGS.has(tag.toLowerCase()) &&
              matchesWholePhrase(fullBag, tag)
          )
          if (
            isNarrowResearch &&
            (entry.broad || !entry.research) &&
            !hasSpecificTag
          ) {
            continue
          }
          const sim = cosineSimilarity(vec, tVec)
          if (sim > bestSim) {
            bestSim = sim
            bestTopic = t
            bestSpecificTag = hasSpecificTag
          }
        }
        if (bestTopic) {
          shortlist.push({
            entry,
            topic: bestTopic,
            sim: bestSim,
            hasSpecificTag: bestSpecificTag,
            docText: catalogTexts[i] ?? entry.name,
          })
        }
      }

      shortlist.sort((a, b) => b.sim - a.sim)
      const topCandidates = shortlist.slice(0, CATALOG_SHORTLIST_CAP)

      // Verify candidates without an explicit non-generic tag match via the calibrated
      // local Cross-Encoder so anisotropic bi-encoder baselines never leak unrelated tech blogs.
      const needsCeCheck = topCandidates.filter((c) => !c.hasSpecificTag)
      const ceProbByCandidate = new Map<(typeof topCandidates)[number], number>()
      if (needsCeCheck.length > 0) {
        try {
          const ceModel =
            profile.embeddingConfig.crossEncoderModel ||
            DEFAULT_CROSS_ENCODER_MODEL
          const probs = await scorePairsWithCrossEncoder(
            needsCeCheck.map((c) => ({
              query: `${c.topic.name}. ${c.topic.description}`.trim(),
              document: c.docText,
            })),
            ceModel
          )
          needsCeCheck.forEach((c, idx) => {
            ceProbByCandidate.set(c, probs[idx] ?? 0)
          })
        } catch {
          // If Cross-Encoder unavailable, require explicit non-generic tag specificity
        }
      }

      const verifiedCatalog = topCandidates.filter(
        (c) =>
          c.hasSpecificTag || (ceProbByCandidate.get(c) ?? 0) >= CROSS_ENCODER_ACCEPT_PROB
      )

      for (const match of verifiedCatalog) {
        if (addedSources.length >= maxNew) break
        const added = appDb.upsertSource({
          connectorType: match.entry.connectorType,
          name: match.entry.name,
          urlOrQuery: match.entry.urlOrQuery,
          siteUrl: match.entry.siteUrl,
          topicId: match.topic.id,
          status: 'trial',
          trustScore: SOURCE_TRUST.trial,
          staged,
          discoveryReason: `Verified catalog match (${match.sim.toFixed(
            2
          )}) for ${match.topic.name}`,
        })
        existingKeys.add(
          `${added.connectorType}::${added.urlOrQuery.toLowerCase()}`
        )
        addedSources.push(added)
      }
    } catch (err) {
      console.warn(
        '[Wirecut] Discovery catalog embedding failed:',
        err instanceof Error ? err.message : err
      )
    }
  }

  // =========================================================================
  // CHANNEL 2: Compiled Facet Query Expansion (HN & ArXiv for user's focus facets)
  // =========================================================================
  for (const topic of topics) {
    if (addedSources.length >= maxNew) break

    const compiled = compileTopicIntent(topic)
    for (const spec of compiled.synthesizedSources) {
      if (addedSources.length >= maxNew) break
      const key = `${spec.connectorType}::${spec.urlOrQuery.toLowerCase()}`
      if (existingKeys.has(key)) continue
      const added = appDb.upsertSource({
        connectorType: spec.connectorType,
        name: spec.name,
        urlOrQuery: spec.urlOrQuery,
        siteUrl: spec.siteUrl,
        topicId: topic.id,
        status: spec.status,
        trustScore: spec.trustScore,
        staged,
        discoveryReason: spec.discoveryReason,
      })
      existingKeys.add(key)
      addedSources.push(added)
    }

    if (addedSources.length >= maxNew) break

    const linkedForTopic = appDb
      .listSources()
      .filter((s) => s.topicId === topic.id && s.status !== 'muted')

    if (linkedForTopic.length >= MIN_LINKED_SOURCES_BEFORE_HN_FALLBACK) {
      continue
    }

    // Fallback clean HN Algolia phrase query for broad non-compiled topics
    const cleanPhrase = topic.name.replace(/[^\w\s-]/g, '').trim()
    const hnQuery = `search:${cleanPhrase}`
    const hnKey = `hackernews::${hnQuery.toLowerCase()}`
    if (
      cleanPhrase.length >= MIN_FALLBACK_PHRASE_CHARS &&
      !existingKeys.has(hnKey)
    ) {
      const added = appDb.upsertSource({
        connectorType: 'hackernews',
        name: `HN Search: ${topic.name}`,
        urlOrQuery: hnQuery,
        siteUrl: `https://hn.algolia.com/?q=${encodeURIComponent(cleanPhrase)}`,
        topicId: topic.id,
        status: 'trial',
        trustScore: SOURCE_TRUST.trial,
        staged,
        discoveryReason: `Auto-expanded HN topic search for ${topic.name}`,
      })
      existingKeys.add(hnKey)
      addedSources.push(added)
    }
  }

  // =========================================================================
  // CHANNEL 3: Open-Web Link-Graph Discovery (upvoted/saved outbound links + top stories)
  // =========================================================================
  if (addedSources.length < maxNew) {
    const candidateOrigins: Array<{
      origin: string
      host: string
      topicId: string | null
      viaSource: string
    }> = []
    const recentlyProbed = appDb.getRecentlyProbedDomains(
      PROBED_DOMAIN_COOLDOWN_DAYS
    )
    const seenHosts = new Set<string>([...existingHosts, ...recentlyProbed])

    const addCandidateUrl = (
      rawUrl: string,
      topicId: string | null,
      viaSource: string
    ) => {
      if (candidateOrigins.length >= maxDomainsToProbe) return
      try {
        const u = new URL(rawUrl)
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return
        const host = u.hostname.replace(/^www\./, '').toLowerCase()
        if (!host || seenHosts.has(host) || SKIP_LINKGRAPH_HOSTS.has(host)) {
          return
        }
        if (/\.(pdf|png|jpg|jpeg|gif|mp4|zip|tar|gz)$/i.test(u.pathname)) return
        seenHosts.add(host)
        candidateOrigins.push({ origin: u.origin, host, topicId, viaSource })
      } catch {
        // ignore malformed URL
      }
    }

    // 3a. Follow outbound links inside explicitly upvoted/saved cached articles first
    const endorsedHtmlRows = appDb.db
      .prepare(
        `SELECT c.primary_topic_id, c.representative_title, ac.clean_html
         FROM clusters c
         JOIN articles_cache ac ON ac.cluster_id = c.id
         WHERE (c.feedback = 1 OR c.saved_at IS NOT NULL)
           AND ac.extraction_fallback = 0
         ORDER BY coalesce(c.feedback_at, c.saved_at, c.published_at) DESC
         LIMIT ?`
      )
      .all(ENDORSED_ARTICLE_SCAN_LIMIT) as Array<{
      primary_topic_id: string | null
      representative_title: string
      clean_html: string
    }>

    const hrefRe = /href=["'](https?:\/\/[^"']+)["']/gi
    for (const row of endorsedHtmlRows) {
      if (candidateOrigins.length >= maxDomainsToProbe) break
      let match: RegExpExecArray | null
      while ((match = hrefRe.exec(row.clean_html)) !== null) {
        addCandidateUrl(
          match[1],
          row.primary_topic_id,
          `outbound link from "${row.representative_title.slice(
            0,
            ENDORSED_TITLE_PREVIEW_CHARS
          )}"`
        )
        if (candidateOrigins.length >= maxDomainsToProbe) break
      }
    }

    // 3b. Then probe direct domains of top ungated clusters (already verified by scale-free ranker gating)
    const topClusters = appDb.queryClusters({
      includeStaged: true,
      hideDownvoted: true,
      limit: TOP_CLUSTERS_SCAN_LIMIT,
    })

    for (const c of topClusters) {
      if (candidateOrigins.length >= maxDomainsToProbe) break
      if (c.isGated) continue
      addCandidateUrl(
        c.canonicalUrl,
        c.primaryTopicId,
        c.sources[0]?.sourceName || 'feed'
      )
    }

    await Promise.all(
      candidateOrigins.map(async (cand) => {
        if (addedSources.length >= maxNew) return
        probedDomains += 1
        try {
          const feeds = await discoverFeedsFromUrl(cand.origin)
          const rssFeed = feeds.find((f) => f.connectorType === 'rss')
          if (!rssFeed) {
            appDb.recordProbedDomain(cand.host, 'no_feed')
            return
          }

          const key = `rss::${rssFeed.urlOrQuery.toLowerCase()}`
          if (existingKeys.has(key)) {
            appDb.recordProbedDomain(cand.host, 'duplicate')
            return
          }

          const probeSource: Source = {
            id: 'probe',
            connectorType: 'rss',
            name: rssFeed.name,
            urlOrQuery: rssFeed.urlOrQuery,
            siteUrl: rssFeed.siteUrl,
            topicId: cand.topicId,
            status: 'trial',
            trustScore: SOURCE_TRUST.trial,
            discoveryReason: null,
            staged,
            etag: null,
            lastModified: null,
            lastFetchedAt: null,
            errorStreak: 0,
            stats: {
              itemsFetched: 0,
              upvotes: 0,
              downvotes: 0,
              saves: 0,
              opens: 0,
              emptySyncs: 0,
            },
            createdAt: new Date().toISOString(),
          }

          const probeRes = await fetchRssSource(probeSource)
          const samplePosts = probeRes.items.slice(0, RSS_PROBE_SAMPLE_POSTS)
          if (samplePosts.length === 0) {
            appDb.recordProbedDomain(cand.host, 'empty_feed')
            return
          }

          const { vectors: postVecs } = await embedTexts(
            samplePosts.map(
              (p) =>
                `${p.title}. ${(p.snippet || '').slice(
                  0,
                  RSS_PROBE_SNIPPET_CHARS
                )}`
            ),
            profile.embeddingConfig,
            profile.llmConfig
          )

          const bestPostScores: Array<{ sim: number; topic: Topic; idx: number }> = []
          for (let pIdx = 0; pIdx < postVecs.length; pIdx += 1) {
            const pVec = postVecs[pIdx]
            let bestSim = 0
            let bestTopic: Topic | null = null
            for (const t of topics) {
              const tVec = topicVectors.get(t.id)
              if (!tVec) continue
              const s = cosineSimilarity(pVec, tVec)
              if (s > bestSim) {
                bestSim = s
                bestTopic = t
              }
            }
            if (bestTopic) {
              bestPostScores.push({ sim: bestSim, topic: bestTopic, idx: pIdx })
            }
          }

          bestPostScores.sort((a, b) => b.sim - a.sim)
          const topSlice = bestPostScores.slice(0, RSS_PROBE_TOP_MATCHES)
          const avgTopSim =
            topSlice.length > 0
              ? topSlice.reduce((sum, x) => sum + x.sim, 0) / topSlice.length
              : 0
          const primaryMatchTopic = topSlice[0]?.topic

          let passesRelevance = false
          if (primaryMatchTopic && topSlice.length > 0) {
            try {
              const ceModel =
                profile.embeddingConfig.crossEncoderModel ||
                DEFAULT_CROSS_ENCODER_MODEL
              const topicQuery = `${primaryMatchTopic.name}. ${primaryMatchTopic.description}`.trim()
              const ceProbs = await scorePairsWithCrossEncoder(
                topSlice.map((entry) => {
                  const p = samplePosts[entry.idx]
                  return {
                    query: topicQuery,
                    document: `${p.title}. ${(p.snippet || '').slice(
                      0,
                      RSS_PROBE_SNIPPET_CHARS
                    )}`,
                  }
                }),
                ceModel
              )
              passesRelevance =
                ceProbs.length > 0 && Math.max(...ceProbs) >= CROSS_ENCODER_ACCEPT_PROB
            } catch {
              // Scale-free lexical fallback when Cross-Encoder is unavailable
              const topicTerms = `${primaryMatchTopic.name} ${primaryMatchTopic.keywords.join(' ')}`
                .toLowerCase()
                .split(/[^a-z0-9]+/)
                .filter(
                  (w) => w.length >= MIN_LEXICAL_TERM_CHARS && !STOP_WORDS.has(w)
                )
              const sampleText = topSlice
                .map((e) => {
                  const p = samplePosts[e.idx]
                  return `${p.title} ${p.snippet || ''}`
                })
                .join(' ')
                .toLowerCase()
              passesRelevance = topicTerms.some((term) =>
                matchesWholePhrase(sampleText, term)
              )
            }
          }

          if (
            primaryMatchTopic &&
            passesRelevance &&
            addedSources.length < maxNew &&
            !existingKeys.has(key)
          ) {
            existingKeys.add(key)
            const added = appDb.upsertSource({
              connectorType: 'rss',
              name: rssFeed.name,
              urlOrQuery: rssFeed.urlOrQuery,
              siteUrl: rssFeed.siteUrl,
              topicId: primaryMatchTopic.id,
              status: 'trial',
              trustScore: SOURCE_TRUST.trial,
              staged,
              discoveryReason: `Link-graph from ${cand.viaSource} (${avgTopSim.toFixed(
                2
              )} semantic match to ${primaryMatchTopic.name})`,
            })
            addedSources.push(added)
            appDb.recordProbedDomain(cand.host, 'added')
          } else {
            appDb.recordProbedDomain(cand.host, 'below_gate')
          }
        } catch {
          appDb.recordProbedDomain(cand.host, 'error')
        }
      })
    )
  }

  return {
    addedSources,
    probedDomains,
    skippedAtCap: false,
  }
}
