import fs from 'node:fs'
import path from 'node:path'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { z } from 'zod'
import type {
  ConnectorType,
  FeedbackValue,
  SourceStatus,
} from '../shared/types.ts'
import { discoverFeedsFromUrl } from './connectors/rss.ts'
import { CLEAN_SOURCE_CATALOG, STARTER_TOPICS } from './db/catalog.ts'
import { AppDatabase } from './db/database.ts'
import {
  DEFAULT_CROSS_ENCODER_MODEL,
  verifyCrossEncoderModel,
} from './embeddings/crossEncoder.ts'
import {
  DEFAULT_LOCAL_EMBEDDING_MODEL,
  getEmbeddingModelId,
  getLocalEmbeddingStatus,
  resolveEffectiveEmbeddingConfig,
  verifyLocalEmbeddingModel,
} from './embeddings/provider.ts'
import { generateBriefingEdition } from './llm/adapter.ts'
import { digDeeperForStream } from './pipeline/deepFetch.ts'
import { runAutonomousDiscovery } from './pipeline/discovery.ts'
import { diversifyClusters } from './pipeline/diversifier.ts'
import {
  getRankingModelState,
  recomputeAllClusterScores,
  runCrossEncoderBackgroundPass,
  scheduleRecomputeClusterScores,
} from './pipeline/ranker.ts'
import { buildMultiInterestTasteProfile } from './pipeline/tasteModel.ts'
import { extractCleanArticleAndDiscussions } from './reader/extractor.ts'
import { buildOpmlXml, parseOpmlFeeds } from './routes/opml.ts'
import { buildCuratedRssXml } from './routes/syndication.ts'
import { SyncEngine } from './scheduler/syncEngine.ts'
import {
  assertSafeOutboundUrl,
  createSessionToken,
  extractClientIp,
  getFeedToken,
  isAuthEnabled,
  LoginRateLimiter,
  parseCookieHeader,
  SESSION_COOKIE_NAME,
  verifyFeedToken,
  verifyPassword,
  verifySessionToken,
} from './security.ts'

export function createServerApp(customDb?: AppDatabase) {
  const appDb = customDb ?? new AppDatabase()
  const syncEngine = new SyncEngine(appDb)
  const loginLimiter = new LoginRateLimiter()
  const startedAtMs = Date.now()
  const app = new Hono()

  // Global security headers
  app.use('*', async (c, next) => {
    await next()
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('X-Frame-Options', 'DENY')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('Permissions-Policy', 'interest-cohort=()')
  })

  // Scoped CORS: enabled in dev or when WIRECUT_CORS_ORIGIN is explicitly configured
  const explicitCorsOrigin = (
    process.env.WIRECUT_CORS_ORIGIN ??
    process.env.SIGNALFEED_CORS_ORIGIN ??
    ''
  ).trim()
  if (explicitCorsOrigin) {
    app.use('/api/*', cors({ origin: explicitCorsOrigin, credentials: true }))
  } else if (process.env.NODE_ENV !== 'production') {
    app.use('/api/*', cors())
  }

  // Global error handler: map Zod validation errors to clean 400 JSON; hide internal stack traces
  app.onError((err, c) => {
    if (err instanceof z.ZodError) {
      const firstIssue = err.issues[0]
      const fieldPath = firstIssue?.path?.length
        ? `${firstIssue.path.join('.')}: `
        : ''
      return c.json(
        {
          error: `Invalid request: ${fieldPath}${firstIssue?.message ?? 'validation failed'}`,
          issues: err.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        },
        400
      )
    }
    console.error('[Wirecut] Unhandled route error:', err)
    return c.json({ error: 'Internal server error' }, 500)
  })

  // Unauthenticated container / reverse-proxy health probe
  app.get('/healthz', (c) => {
    try {
      appDb.db.prepare('SELECT 1').get()
      return c.json({
        status: 'ok',
        uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
      })
    } catch {
      return c.json({ status: 'error' }, 503)
    }
  })

  // Optional password-lock auth (active only when SIGNALFEED_PASSWORD is set)
  app.get('/api/auth/status', (c) => {
    const enabled = isAuthEnabled()
    const cookies = parseCookieHeader(c.req.header('cookie'))
    const authenticated = !enabled || verifySessionToken(cookies[SESSION_COOKIE_NAME])
    return c.json({
      authEnabled: enabled,
      authenticated,
      feedToken: enabled && authenticated ? getFeedToken() : null,
    })
  })

  app.post('/api/auth/login', async (c) => {
    if (!isAuthEnabled()) {
      return c.json({ authenticated: true, authEnabled: false })
    }

    const clientIp = extractClientIp({
      xForwardedFor: c.req.header('x-forwarded-for'),
      xRealIp: c.req.header('x-real-ip'),
    })
    const rate = loginLimiter.check(clientIp)
    if (!rate.allowed) {
      c.header('Retry-After', String(rate.retryAfterSec))
      return c.json(
        {
          error: `Too many failed login attempts. Try again in ${rate.retryAfterSec}s.`,
          retryAfterSec: rate.retryAfterSec,
        },
        429
      )
    }

    const { password } = z
      .object({ password: z.string() })
      .parse(await c.req.json())

    if (!verifyPassword(password)) {
      loginLimiter.recordFailure(clientIp)
      return c.json({ error: 'Invalid password' }, 401)
    }

    loginLimiter.reset(clientIp)
    const token = createSessionToken()
    const isHttps =
      c.req.header('x-forwarded-proto') === 'https' ||
      c.req.url.startsWith('https://')
    const cookieParts = [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
      'HttpOnly',
      'SameSite=Lax',
      'Path=/',
      `Max-Age=${60 * 60 * 24 * 30}`,
      ...(isHttps ? ['Secure'] : []),
    ]
    c.header('Set-Cookie', cookieParts.join('; '))
    return c.json({
      authenticated: true,
      authEnabled: true,
      feedToken: getFeedToken(),
    })
  })

  app.post('/api/auth/logout', (c) => {
    c.header(
      'Set-Cookie',
      `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`
    )
    return c.json({ authenticated: !isAuthEnabled() })
  })

  app.use('/api/*', async (c, next) => {
    if (!isAuthEnabled()) return next()
    const reqPath = c.req.path
    if (
      reqPath === '/api/auth/status' ||
      reqPath === '/api/auth/login' ||
      reqPath === '/api/auth/logout'
    ) {
      return next()
    }
    const cookies = parseCookieHeader(c.req.header('cookie'))
    if (!verifySessionToken(cookies[SESSION_COOKIE_NAME])) {
      return c.json(
        { error: 'Authentication required', authRequired: true },
        401
      )
    }
    return next()
  })

  // Health & bootstrap state
  app.get('/api/bootstrap', (c) => {
    syncEngine.recordHeartbeat()
    return c.json({
      profile: appDb.getProfile(),
      topics: appDb.listTopics(),
      sources: appDb.listSources(),
      latestBriefing: appDb.getLatestBriefing(),
      stagedSummary: appDb.getStagedSummary(),
      starterTopics: STARTER_TOPICS,
      catalogCount: CLEAN_SOURCE_CATALOG.length,
      embeddingStatus: getLocalEmbeddingStatus(),
    })
  })

  // Active-session heartbeat (keeps background staged discovery running while app is open)
  app.post('/api/heartbeat', (c) => {
    syncEngine.recordHeartbeat()
    return c.json({
      stagedSummary: appDb.getStagedSummary(),
      syncInProgress: appDb.syncInProgress,
      embeddingStatus: getLocalEmbeddingStatus(),
    })
  })

  // Flush staged background sources & stories into the live feed (on Reset or bottom-of-feed)
  app.post('/api/feed/flush', async (c) => {
    const flushed = appDb.flushStagedContent()
    await scheduleRecomputeClusterScores(appDb)
    const briefing = await generateBriefingEdition(appDb)
    return c.json({
      flushed,
      stagedSummary: appDb.getStagedSummary(),
      sources: appDb.listSources(),
      latestBriefing: briefing,
    })
  })

  // Profile & Onboarding update
  app.put('/api/profile', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>
    const prev = appDb.getProfile()
    const updated = appDb.updateProfile(body)

    const rankingAffectingChange =
      body.antiInterestsText !== undefined ||
      body.mutedTerms !== undefined ||
      body.embeddingConfig !== undefined ||
      (body.uiPrefs !== undefined &&
        (prev.uiPrefs.explorationMode !== updated.uiPrefs.explorationMode ||
          prev.uiPrefs.diversityMode !== updated.uiPrefs.diversityMode))

    if (rankingAffectingChange) {
      void scheduleRecomputeClusterScores(appDb)
    }

    return c.json({ profile: updated })
  })

  app.post('/api/onboarding/complete', async (c) => {
    const schema = z.object({
      antiInterestsText: z.string().optional(),
      mutedTerms: z.array(z.string()).optional(),
      topics: z
        .array(
          z.object({
            id: z.string().optional(),
            name: z.string().min(2),
            description: z.string(),
            keywords: z.array(z.string()).optional(),
            weight: z.number().optional(),
            enabled: z.boolean().optional(),
          })
        )
        .optional(),
    })

    const payload = schema.parse(await c.req.json())

    if (payload.topics) {
      for (const t of payload.topics) {
        appDb.upsertTopic(t)
      }
    }

    appDb.updateProfile({
      onboardingCompleted: true,
      antiInterestsText: payload.antiInterestsText,
      mutedTerms: payload.mutedTerms,
    })

    await runAutonomousDiscovery(appDb, {
      staged: false,
      maxNew: 4,
      ignoreTrialCap: true,
    })
    await recomputeAllClusterScores(appDb)

    const unfetched = appDb
      .getFetchableSources()
      .filter((s) => !s.lastFetchedAt)
      .map((s) => s.id)

    if (unfetched.length > 0 && !appDb.syncInProgress) {
      void syncEngine.runSync({
        sourceIds: unfetched,
        forceBriefing: true,
        staged: false,
      })
    } else {
      await generateBriefingEdition(appDb)
    }

    return c.json({
      profile: appDb.getProfile(),
      topics: appDb.listTopics(),
      sources: appDb.listSources(),
      latestBriefing: appDb.getLatestBriefing(),
      stagedSummary: appDb.getStagedSummary(),
    })
  })

  app.get('/api/ranking-model', (c) => {
    return c.json({ rankingModel: getRankingModelState(appDb) })
  })

  app.post('/api/ranking-model/reset', async (c) => {
    appDb.resetRankingModel()
    await recomputeAllClusterScores(appDb)
    return c.json({ rankingModel: getRankingModelState(appDb) })
  })

  app.post('/api/ranking-model/cross-encode', async (c) => {
    void runCrossEncoderBackgroundPass(appDb, 40)
    return c.json({ started: true, rankingModel: getRankingModelState(appDb) })
  })

  app.post('/api/embeddings/verify', async (c) => {
    const { model, kind } = z
      .object({
        model: z.string().min(3).max(160),
        kind: z.enum(['bi_encoder', 'cross_encoder']).default('bi_encoder'),
      })
      .parse(await c.req.json())

    try {
      const current = appDb.getProfile()

      if (kind === 'cross_encoder') {
        const verified = await verifyCrossEncoderModel(model)
        const existing = current.embeddingConfig.savedCrossEncoderModels ?? []
        const nextSaved = Array.from(
          new Set([
            ...existing,
            ...(verified.model !== DEFAULT_CROSS_ENCODER_MODEL
              ? [verified.model]
              : []),
          ])
        )
        const updatedProfile = appDb.updateProfile({
          embeddingConfig: {
            ...current.embeddingConfig,
            savedCrossEncoderModels: nextSaved,
          },
        })
        return c.json({
          verified: true,
          kind,
          model: verified.model,
          dims: 1,
          dtype: verified.dtype,
          profile: updatedProfile,
        })
      }

      const verified = await verifyLocalEmbeddingModel(model)
      const existing = current.embeddingConfig.savedModels ?? []
      const nextSaved = Array.from(
        new Set([
          ...existing,
          ...(verified.model !== DEFAULT_LOCAL_EMBEDDING_MODEL
            ? [verified.model]
            : []),
        ])
      )
      const updatedProfile = appDb.updateProfile({
        embeddingConfig: {
          ...current.embeddingConfig,
          savedModels: nextSaved,
        },
      })
      return c.json({
        verified: true,
        kind,
        model: verified.model,
        dims: verified.dims,
        dtype: verified.dtype,
        profile: updatedProfile,
      })
    } catch (err) {
      return c.json(
        {
          verified: false,
          error:
            err instanceof Error
              ? err.message
              : 'Model verification failed.',
        },
        400
      )
    }
  })

  // Topics CRUD
  app.get('/api/topics', (c) => c.json({ topics: appDb.listTopics() }))

  app.post('/api/topics', async (c) => {
    const schema = z.object({
      id: z.string().optional(),
      name: z.string().min(2),
      description: z.string().default(''),
      keywords: z.array(z.string()).optional(),
      weight: z.number().min(0.2).max(3).optional(),
      color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
      enabled: z.boolean().optional(),
    })
    const body = schema.parse(await c.req.json())
    const topic = appDb.upsertTopic(body)
    await recomputeAllClusterScores(appDb)

    // Quietly run autonomous discovery in background (staged) for the new/updated topic
    if (topic.enabled && !appDb.syncInProgress) {
      void syncEngine.runBackgroundDiscoveryPass()
    }

    return c.json({
      topic,
      topics: appDb.listTopics(),
      sources: appDb.listSources(),
      stagedSummary: appDb.getStagedSummary(),
    })
  })

  app.patch('/api/topics/:id/color', async (c) => {
    const schema = z.object({
      color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable(),
    })
    const { color } = schema.parse(await c.req.json())
    const topic = appDb.updateTopicColor(c.req.param('id'), color)
    if (!topic) return c.json({ error: 'Topic not found' }, 404)
    return c.json({
      topic,
      topics: appDb.listTopics(),
    })
  })

  app.delete('/api/topics/:id', async (c) => {
    appDb.deleteTopic(c.req.param('id'))
    await recomputeAllClusterScores(appDb)
    return c.json({ topics: appDb.listTopics() })
  })

  // Sources & Auto-Discovery
  app.get('/api/sources', (c) => c.json({ sources: appDb.listSources() }))

  // OPML 2.0 Export & 1-Click Import
  app.get('/api/sources/opml', (c) => {
    const xml = buildOpmlXml(appDb.listSources(), appDb.listTopics())
    return c.body(xml, 200, {
      'Content-Type': 'text/x-opml; charset=utf-8',
      'Content-Disposition':
        'attachment; filename="wirecut-subscriptions.opml"',
    })
  })

  app.post('/api/sources/opml', async (c) => {
    const { opmlXml } = z
      .object({ opmlXml: z.string().min(10).max(1_000_000) })
      .parse(await c.req.json())

    const parsedFeeds = parseOpmlFeeds(opmlXml)
    if (parsedFeeds.length === 0) {
      return c.json(
        { error: 'No valid RSS/Atom <outline xmlUrl="..."/> feeds found in OPML.' },
        400
      )
    }

    const existingUrls = new Set(
      appDb
        .listSources()
        .filter((s) => s.connectorType === 'rss')
        .map((s) => s.urlOrQuery.trim().toLowerCase())
    )
    const topicByLowerName = new Map(
      appDb.listTopics().map((t) => [t.name.trim().toLowerCase(), t.id])
    )

    let imported = 0
    let skipped = 0
    let invalid = 0
    const importedSourceIds: string[] = []

    for (const feed of parsedFeeds) {
      const normalizedKey = feed.xmlUrl.trim().toLowerCase()
      if (existingUrls.has(normalizedKey)) {
        skipped += 1
        continue
      }
      try {
        await assertSafeOutboundUrl(feed.xmlUrl)
      } catch {
        invalid += 1
        continue
      }

      const matchedTopicId = feed.folder
        ? (topicByLowerName.get(feed.folder.trim().toLowerCase()) ?? null)
        : null

      const created = appDb.upsertSource({
        connectorType: 'rss',
        name: feed.title,
        urlOrQuery: feed.xmlUrl,
        siteUrl: feed.htmlUrl || feed.xmlUrl,
        topicId: matchedTopicId,
        status: 'active',
        staged: false,
      })
      importedSourceIds.push(created.id)
      existingUrls.add(normalizedKey)
      imported += 1
    }

    let syncing = false
    if (importedSourceIds.length > 0 && !appDb.syncInProgress) {
      syncing = true
      void syncEngine
        .runSync({
          sourceIds: importedSourceIds,
          staged: false,
          runDiscovery: false,
        })
        .catch((err) => {
          console.warn('[Wirecut] OPML background sync error:', err)
        })
    }

    return c.json({
      imported,
      skipped,
      invalid,
      syncing,
      totalParsed: parsedFeeds.length,
      sources: appDb.listSources(),
    })
  })

  app.post('/api/sources/discover', async (c) => {
    const { url } = z
      .object({ url: z.string().min(2) })
      .parse(await c.req.json())
    try {
      const candidates = await discoverFeedsFromUrl(url)
      return c.json({ candidates })
    } catch (err) {
      return c.json(
        {
          error:
            err instanceof Error
              ? err.message
              : 'Could not discover clean feed at URL',
          candidates: [],
        },
        400
      )
    }
  })

  // Manual trigger for 3-channel autonomous source discovery
  app.post('/api/sources/discover-auto', async (c) => {
    const disc = await runAutonomousDiscovery(appDb, {
      staged: false,
      maxNew: 4,
      ignoreTrialCap: true,
    })
    if (disc.addedSources.length > 0) {
      await syncEngine.runSync({
        sourceIds: disc.addedSources.map((s) => s.id),
        staged: false,
      })
    }
    return c.json({
      addedCount: disc.addedSources.length,
      addedSources: disc.addedSources,
      probedDomains: disc.probedDomains,
      sources: appDb.listSources(),
      stagedSummary: appDb.getStagedSummary(),
    })
  })

  app.post('/api/sources', async (c) => {
    const schema = z.object({
      connectorType: z.enum([
        'rss',
        'hackernews',
        'lobsters',
        'reddit',
        'github',
        'bluesky',
        'arxiv',
      ]),
      name: z.string().min(1),
      urlOrQuery: z.string().min(1),
      siteUrl: z.string().default(''),
      topicId: z.string().nullable().optional(),
      status: z
        .enum(['pinned', 'active', 'trial', 'decayed', 'muted'])
        .optional(),
    })
    const input = schema.parse(await c.req.json())
    const source = appDb.upsertSource({
      ...input,
      siteUrl: input.siteUrl || input.urlOrQuery,
      status: input.status ?? 'pinned',
      staged: false,
    })

    const summary = await syncEngine.runSync({
      sourceIds: [source.id],
      staged: false,
    })
    return c.json({
      source: appDb.getSourceById(source.id),
      sources: appDb.listSources(),
      sync: summary,
    })
  })

  app.patch('/api/sources/:id', async (c) => {
    const { status } = z
      .object({
        status: z.enum(['pinned', 'active', 'trial', 'decayed', 'muted']),
      })
      .parse(await c.req.json())
    const updated = appDb.updateSourceStatus(
      c.req.param('id'),
      status as SourceStatus
    )
    await recomputeAllClusterScores(appDb)
    return c.json({ source: updated, sources: appDb.listSources() })
  })

  app.delete('/api/sources/:id', async (c) => {
    appDb.deleteSource(c.req.param('id'))
    await recomputeAllClusterScores(appDb)
    return c.json({ sources: appDb.listSources() })
  })

  // Stream & Briefing Queries
  app.get('/api/stream', (c) => {
    const topicId = c.req.query('topicId') || undefined
    const connectorType = (c.req.query('connectorType') || undefined) as
      | ConnectorType
      | undefined
    const sourceId = c.req.query('sourceId') || undefined
    const savedOnly = c.req.query('savedOnly') === 'true'
    const unreadOnly = c.req.query('unreadOnly') === 'true'
    const showGated = c.req.query('showGated') === 'true'
    const searchQuery = c.req.query('q') || undefined
    const minScore = c.req.query('minScore')
      ? Number(c.req.query('minScore'))
      : undefined
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : 30
    const offset = c.req.query('offset') ? Number(c.req.query('offset')) : 0

    const profile = appDb.getProfile()
    const diversityMode = profile.uiPrefs.diversityMode ?? 'balanced'
    const explorationMode = profile.uiPrefs.explorationMode ?? 'low'
    const skipExploration = Boolean(sourceId || savedOnly || searchQuery || showGated)
    const shouldRerank =
      !savedOnly &&
      !searchQuery &&
      offset === 0 &&
      (diversityMode !== 'off' || (!skipExploration && explorationMode !== 'off'))

    const fetchLimit = shouldRerank
      ? Math.min(260, Math.max(limit * 2, 140))
      : limit

    let clusters = appDb.queryClusters({
      topicId,
      connectorType,
      sourceId,
      savedOnly,
      unreadOnly,
      includeGated: showGated,
      searchQuery,
      minScore,
      limit: fetchLimit,
      offset,
    })

    if (shouldRerank && clusters.length > 1) {
      const effCfg = resolveEffectiveEmbeddingConfig(
        profile.embeddingConfig,
        profile.llmConfig
      )
      const modelId = getEmbeddingModelId(effCfg)
      const positiveEntries =
        !skipExploration && explorationMode !== 'off'
          ? appDb.getPositiveFeedbackEntries(120)
          : []
      const vectors = appDb.getEmbeddingsForClusterIds(
        [...clusters.map((item) => item.id), ...positiveEntries.map((e) => e.id)],
        modelId
      )
      const positiveCentroids =
        positiveEntries.length > 0
          ? buildMultiInterestTasteProfile(
              positiveEntries
                .map((e) => {
                  const vector = vectors.get(e.id)
                  return vector
                    ? {
                        topicId: e.primaryTopicId,
                        vector,
                        timestampIso: e.interactionAt,
                        polarity: 1 as const,
                      }
                    : null
                })
                .filter((x): x is NonNullable<typeof x> => Boolean(x))
            ).positiveCentroids
          : []
      const sourceInteractionCounts =
        !skipExploration && explorationMode !== 'off'
          ? appDb.getSourceInteractionCounts()
          : undefined

      clusters = diversifyClusters(clusters, vectors, {
        limit,
        mode: diversityMode,
        explorationMode,
        skipTopicDiversity: Boolean(topicId),
        skipSourceDiversity: Boolean(sourceId),
        skipExploration,
        positiveCentroids,
        sourceInteractionCounts,
      })
    }

    return c.json({
      clusters,
      stagedSummary: appDb.getStagedSummary(),
    })
  })

  // Endless Stream loader: flushes staged items, paginates DB, and digs deeper into HN/ArXiv archives on the fly
  app.post('/api/stream/load-more', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      topicId?: string
      connectorType?: ConnectorType
      sourceId?: string
      unreadOnly?: boolean
      showGated?: boolean
      q?: string
      excludeIds?: string[]
    }

    const excludeList = body.excludeIds ?? []
    const excludeSet = new Set<string>(excludeList)

    // 1. Promote any staged background discoveries immediately into the live stream
    if (appDb.getStagedSummary().stagedClustersCount > 0) {
      appDb.flushStagedContent()
    }

    const profile = appDb.getProfile()
    const diversityMode = profile.uiPrefs.diversityMode ?? 'balanced'
    const explorationMode = profile.uiPrefs.explorationMode ?? 'low'
    const skipExploration = Boolean(body.sourceId || body.q || body.showGated)
    const shouldRerank =
      !body.q &&
      (diversityMode !== 'off' || (!skipExploration && explorationMode !== 'off'))

    const fetchFreshBatch = () => {
      const pool = appDb.queryClusters({
        topicId: body.topicId || undefined,
        connectorType: body.connectorType || undefined,
        sourceId: body.sourceId || undefined,
        unreadOnly: Boolean(body.unreadOnly),
        includeGated: Boolean(body.showGated),
        searchQuery: body.q || undefined,
        limit: excludeSet.size + 80,
        offset: 0,
      })
      const remaining = pool.filter((item) => !excludeSet.has(item.id))
      if (!shouldRerank || remaining.length <= 1) {
        return remaining.slice(0, 25)
      }

      const tailIds = excludeList.slice(-4)
      const seedWindow =
        tailIds.length > 0
          ? appDb.queryClusters({
              clusterIds: tailIds,
              includeGated: true,
              includeStaged: true,
              hideDownvoted: false,
            })
          : []

      const effCfg = resolveEffectiveEmbeddingConfig(
        profile.embeddingConfig,
        profile.llmConfig
      )
      const modelId = getEmbeddingModelId(effCfg)
      const candidates = remaining.slice(0, 80)
      const positiveEntries =
        !skipExploration && explorationMode !== 'off'
          ? appDb.getPositiveFeedbackEntries(120)
          : []
      const vectors = appDb.getEmbeddingsForClusterIds(
        [
          ...seedWindow.map((s) => s.id),
          ...candidates.map((x) => x.id),
          ...positiveEntries.map((e) => e.id),
        ],
        modelId
      )
      const positiveCentroids =
        positiveEntries.length > 0
          ? buildMultiInterestTasteProfile(
              positiveEntries
                .map((e) => {
                  const vector = vectors.get(e.id)
                  return vector
                    ? {
                        topicId: e.primaryTopicId,
                        vector,
                        timestampIso: e.interactionAt,
                        polarity: 1 as const,
                      }
                    : null
                })
                .filter((x): x is NonNullable<typeof x> => Boolean(x))
            ).positiveCentroids
          : []
      const sourceInteractionCounts =
        !skipExploration && explorationMode !== 'off'
          ? appDb.getSourceInteractionCounts()
          : undefined

      return diversifyClusters(candidates, vectors, {
        limit: 25,
        mode: diversityMode,
        explorationMode,
        skipTopicDiversity: Boolean(body.topicId),
        skipSourceDiversity: Boolean(body.sourceId),
        skipExploration,
        positiveCentroids,
        sourceInteractionCounts,
        seedWindow,
      })
    }

    let nextClusters = fetchFreshBatch()

    // 2. Only dig deeper into HN/ArXiv archives when viewing All, HN, or ArXiv (not a specific individual source)
    const supportsDeepArchive =
      !body.sourceId &&
      (!body.connectorType ||
        body.connectorType === 'hackernews' ||
        body.connectorType === 'arxiv')

    let deepFetched = 0
    if (supportsDeepArchive && nextClusters.length < 10 && !body.q) {
      const deep = await digDeeperForStream(appDb, {
        topicId: body.topicId || undefined,
      })
      deepFetched = deep.fetchedItems
      nextClusters = fetchFreshBatch()
    }

    return c.json({
      clusters: nextClusters,
      deepFetched,
      stagedSummary: appDb.getStagedSummary(),
    })
  })

  app.get('/api/briefing', (c) => {
    return c.json({
      briefing: appDb.getLatestBriefing(),
      stagedSummary: appDb.getStagedSummary(),
    })
  })

  app.post('/api/briefing/generate', async (c) => {
    appDb.flushStagedContent()
    await recomputeAllClusterScores(appDb)
    const briefing = await generateBriefingEdition(appDb)
    return c.json({
      briefing,
      stagedSummary: appDb.getStagedSummary(),
    })
  })

  // Explicit Sync / Reset Feed: flushes staged items + polls live + refreshes Briefing
  app.post('/api/sync', async (c) => {
    const body = await c.req.json().catch(() => ({}))
    appDb.flushStagedContent()
    const summary = await syncEngine.runSync({
      forceBriefing: Boolean(body?.forceBriefing ?? true),
      generateBriefingIfEmpty: true,
      staged: false,
      runDiscovery: true,
    })
    return c.json({
      summary,
      profile: appDb.getProfile(),
      sources: appDb.listSources(),
      latestBriefing: appDb.getLatestBriefing(),
      stagedSummary: appDb.getStagedSummary(),
    })
  })

  // Viewport impression fatigue tracking (unread/unvoted stories scrolled past repeatedly)
  app.post('/api/stream/impressions', async (c) => {
    const { clusterIds } = z
      .object({
        clusterIds: z.array(z.string().min(1)).max(40),
      })
      .parse(await c.req.json())

    const res = appDb.recordImpressions(clusterIds)
    if (res.fatigued > 0) {
      void scheduleRecomputeClusterScores(appDb)
    }
    return c.json(res)
  })

  // Cluster Feedback, Bookmark, Read State & Clean Reader Extraction
  app.post('/api/clusters/:id/interact', async (c) => {
    const schema = z.object({
      markRead: z.boolean().optional(),
      toggleSaved: z.boolean().optional(),
      saved: z.boolean().optional(),
      feedback: z.union([z.literal(-1), z.literal(0), z.literal(1)]).optional(),
    })
    const action = schema.parse(await c.req.json())
    const updated = appDb.recordClusterInteraction(c.req.param('id'), {
      ...action,
      feedback: action.feedback as FeedbackValue | undefined,
    })
    if (!updated) return c.json({ error: 'Not found' }, 404)
    void scheduleRecomputeClusterScores(appDb)
    return c.json({
      cluster: appDb.getClusterById(updated.id),
      sources: appDb.listSources(),
      topics: appDb.listTopics(),
    })
  })

  app.get('/api/clusters/:id/reader', async (c) => {
    const id = c.req.param('id')
    const force = c.req.query('refresh') === 'true'
    const cluster = appDb.getClusterById(id)
    if (!cluster) return c.json({ error: 'Story not found' }, 404)

    appDb.recordClusterInteraction(id, { markRead: true })

    if (!force) {
      const cached = appDb.getCachedArticle(id)
      if (cached) {
        return c.json({
          article: cached,
          cluster: appDb.getClusterById(id),
        })
      }
    }

    const extracted = await extractCleanArticleAndDiscussions(cluster)
    appDb.saveCachedArticle(extracted)
    // Refresh embedding & scores asynchronously with the newly extracted clean article lead
    void scheduleRecomputeClusterScores(appDb)

    return c.json({
      article: extracted,
      cluster: appDb.getClusterById(id),
    })
  })

  // Personal /feed.xml RSS Syndication Endpoint
  app.get('/feed.xml', (c) => {
    if (isAuthEnabled()) {
      const cookies = parseCookieHeader(c.req.header('cookie'))
      const tokenParam = c.req.query('token')
      const hasSession = verifySessionToken(cookies[SESSION_COOKIE_NAME])
      const hasFeedToken = verifyFeedToken(tokenParam)
      if (!hasSession && !hasFeedToken) {
        return c.text('Authentication required. Pass ?token=<feedToken> or sign in.', 401)
      }
    }
    const clusters = appDb.queryClusters({
      hideDownvoted: true,
      limit: 30,
    })
    const origin = new URL(c.req.url).origin
    const xml = buildCuratedRssXml(clusters, origin)
    return c.body(xml, 200, {
      'Content-Type': 'application/rss+xml; charset=utf-8',
    })
  })

  // Serve built SPA in production mode
  const distDir = path.resolve(process.cwd(), 'web', 'dist')
  if (fs.existsSync(distDir)) {
    app.use('/*', serveStatic({ root: './web/dist' }))
    app.get('*', (c) => {
      const indexHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf-8')
      return c.html(indexHtml)
    })
  }

  return { app, appDb, syncEngine }
}

// Start HTTP server if executed directly
const isMain =
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith('server/index.ts')

if (isMain) {
  const port = Number(process.env.PORT || 3456)
  const { app, appDb, syncEngine } = createServerApp()
  syncEngine.startBackgroundLoop()

  const server = serve({ fetch: app.fetch, port }, (info) => {
    console.log(`[Wirecut] Server listening on http://127.0.0.1:${info.port}`)
  })

  let shuttingDown = false
  const shutdown = (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`[Wirecut] Received ${signal}, shutting down cleanly…`)
    syncEngine.stop()
    server.close(() => {
      try {
        appDb.db.close()
      } catch {
        // already closed
      }
      process.exit(0)
    })
    setTimeout(() => {
      try {
        appDb.db.close()
      } catch {
        // ignore
      }
      process.exit(0)
    }, 5000).unref()
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}
