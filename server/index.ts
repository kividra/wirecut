import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { z } from 'zod'
import {
  API_CREDENTIAL_MAX_LENGTH,
  BRIEFING_ITEMS,
  CONTENT_MIX_PRIMARY_SHARE,
  CROSS_ENCODER_BG_MAX_PAIRS,
  DEFAULT_PORT,
  IMPRESSION_BATCH_MAX,
  POSITIVE_TASTE_HISTORY_LIMIT,
  SESSION_TTL_SECONDS,
  SOURCE_TRUST,
  STREAM_LOAD_MORE_MIN_THRESHOLD,
  SYNC_INTERVAL_MINUTES,
  TOPIC_NAME_MIN_LENGTH,
  TOPIC_WEIGHT,
} from '../shared/constants.ts'
import type {
  ConnectorType,
  ContentKind,
  FeedbackValue,
  SourceStatus,
  TopicContentMix,
  UserProfile,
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
import {
  generateBriefingEdition,
  listAvailableLlmModels,
} from './llm/adapter.ts'
import { digDeeperForStream } from './pipeline/deepFetch.ts'
import { runAutonomousDiscovery } from './pipeline/discovery.ts'
import { diversifyClusters } from './pipeline/diversifier.ts'
import {
  getRankingModelState,
  runCrossEncoderBackgroundPass,
  scheduleRecomputeClusterScores,
} from './pipeline/ranker.ts'
import { runWebSearchScout } from './pipeline/sourceScout.ts'
import { buildMultiInterestTasteProfile } from './pipeline/tasteModel.ts'
import { runTopicCoach } from './pipeline/topicCoach.ts'
import { compileTopicIntent } from './pipeline/topicCompiler.ts'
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

const MAX_ANTI_INTERESTS_CHARS = 4000
const MAX_MUTED_TERM_CHARS = 120
const MAX_MUTED_TERMS = 200
const MAX_BRIEFING_TIME_CHARS = 16
const MAX_BRIEFING_TIMES = 12
const MAX_MODEL_NAME_CHARS = 160
const MIN_MODEL_NAME_CHARS = 3
const MAX_SAVED_MODELS = 30
const MAX_COACH_MESSAGE_CHARS = 2000
const MAX_COACH_MESSAGES = 20
const MIN_OPML_XML_CHARS = 10
const MAX_OPML_XML_CHARS = 1_000_000
const MIN_DISCOVER_URL_CHARS = 2
const MANUAL_DISCOVERY_MAX_NEW = 4
const MAX_STEERING_NOTE_CHARS = 400
const MAX_SCOUT_APPLY_BATCH = 30
const MAX_SOURCE_NAME_CHARS = 160
const MAX_SOURCE_URL_CHARS = 600
const MAX_SCOUT_RATIONALE_CHARS = 600
const MAX_SCOUT_META_NOTE_CHARS = 300
const MAX_SCOUT_TOPIC_NAME_CHARS = 140
const MAX_SCOUT_TOPIC_LIST = 20
const MAX_ISO_TIMESTAMP_CHARS = 64
const STREAM_DEFAULT_LIMIT = 30
const STREAM_MAX_LIMIT = 200
const RERANK_POOL_MULTIPLIER = 3
const RERANK_POOL_MIN = 180
const RERANK_POOL_MAX = 260
const LOAD_MORE_MAX_EXCLUDES = 2000
const LOAD_MORE_POOL_BUFFER = 120
const LOAD_MORE_PAGE_SIZE = 25
const LOAD_MORE_SEED_TAIL = 4
const LOAD_MORE_CANDIDATE_CAP = 80
const SYNDICATION_FEED_LIMIT = 30
const STATIC_ASSET_MAX_AGE_SEC = 31536000
const SHUTDOWN_FORCE_EXIT_MS = 4000

export interface ServerAppOptions {
  staticDir?: string
}

export function createServerApp(
  customDb?: AppDatabase,
  options: ServerAppOptions = {}
) {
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

  // Global error handler: map Zod & JSON parse errors to clean 400 JSON; hide internal stack traces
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
    if (err instanceof SyntaxError) {
      return c.json({ error: 'Invalid JSON request body' }, 400)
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

  // Optional password-lock auth (active only when WIRECUT_PASSWORD is set)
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

    const remoteAddress = (
      c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined
    )?.incoming?.socket?.remoteAddress
    const clientIp = extractClientIp({
      xForwardedFor: c.req.header('x-forwarded-for'),
      xRealIp: c.req.header('x-real-ip'),
      remoteAddress,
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
      `Max-Age=${SESSION_TTL_SECONDS}`,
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
    const profilePatchSchema = z.object({
      onboardingCompleted: z.boolean().optional(),
      antiInterestsText: z.string().max(MAX_ANTI_INTERESTS_CHARS).optional(),
      mutedTerms: z
        .array(z.string().max(MAX_MUTED_TERM_CHARS))
        .max(MAX_MUTED_TERMS)
        .optional(),
      briefingSchedule: z
        .object({
          syncIntervalMinutes: z
            .number()
            .min(SYNC_INTERVAL_MINUTES.min)
            .max(SYNC_INTERVAL_MINUTES.max)
            .optional(),
          briefingTimes: z
            .array(z.string().max(MAX_BRIEFING_TIME_CHARS))
            .max(MAX_BRIEFING_TIMES)
            .optional(),
          maxBriefingItems: z
            .number()
            .min(BRIEFING_ITEMS.min)
            .max(BRIEFING_ITEMS.max)
            .optional(),
        })
        .optional(),
      llmConfig: z
        .object({
          provider: z
            .enum([
              'none',
              'openrouter',
              'perplexity',
              'gemini',
              'openai',
              'anthropic',
              'cheaperinference',
              'ollama',
            ])
            .optional(),
          apiKey: z.string().max(API_CREDENTIAL_MAX_LENGTH).optional(),
          model: z.string().max(MAX_MODEL_NAME_CHARS).optional(),
          baseUrl: z.string().max(API_CREDENTIAL_MAX_LENGTH).optional(),
          webSearchEnabled: z.boolean().optional(),
        })
        .optional(),
      embeddingConfig: z
        .object({
          provider: z
            .enum([
              'local',
              'openrouter',
              'cheaperinference',
              'gemini',
              'openai',
              'ollama',
            ])
            .optional(),
          model: z.string().max(MAX_MODEL_NAME_CHARS).optional(),
          apiKey: z.string().max(API_CREDENTIAL_MAX_LENGTH).optional(),
          baseUrl: z.string().max(API_CREDENTIAL_MAX_LENGTH).optional(),
          textStrategy: z.enum(['concise', 'rich']).optional(),
          savedModels: z
            .array(z.string().max(MAX_MODEL_NAME_CHARS))
            .max(MAX_SAVED_MODELS)
            .optional(),
          crossEncoderModel: z.string().max(MAX_MODEL_NAME_CHARS).optional(),
          savedCrossEncoderModels: z
            .array(z.string().max(MAX_MODEL_NAME_CHARS))
            .max(MAX_SAVED_MODELS)
            .optional(),
        })
        .optional(),
      uiPrefs: z
        .object({
          density: z.enum(['comfortable', 'compact']).optional(),
          theme: z.enum(['light', 'dark']).optional(),
          diversityMode: z.enum(['off', 'balanced', 'high']).optional(),
          explorationMode: z.enum(['off', 'low', 'balanced', 'high']).optional(),
        })
        .optional(),
    })

    const body = profilePatchSchema.parse(await c.req.json())
    const prev = appDb.getProfile()
    const updated = appDb.updateProfile(
      body as Partial<Omit<UserProfile, 'syncInProgress'>>
    )

    const rankingAffectingChange =
      body.antiInterestsText !== undefined ||
      body.mutedTerms !== undefined ||
      body.embeddingConfig !== undefined ||
      (body.uiPrefs !== undefined &&
        (prev.uiPrefs.explorationMode !== updated.uiPrefs.explorationMode ||
          prev.uiPrefs.diversityMode !== updated.uiPrefs.diversityMode))

    if (rankingAffectingChange) {
      void scheduleRecomputeClusterScores(appDb).catch((err) => {
        if (
          !(err instanceof Error) ||
          !err.message.includes('database is not open')
        ) {
          console.warn('[Wirecut] Profile update score recompute failed:', err)
        }
      })
    }

    return c.json({ profile: updated })
  })

  const contentKindEnum = z.enum([
    'paper',
    'opportunity',
    'essay',
    'release',
    'discussion',
    'industry_policy',
  ])
  const contentMixSchema = z.object({
    primaryKind: contentKindEnum.nullable(),
    primaryShare: z
      .number()
      .min(CONTENT_MIX_PRIMARY_SHARE.min)
      .max(CONTENT_MIX_PRIMARY_SHARE.max),
    enabledKinds: z.array(contentKindEnum).min(1),
  })

  app.post('/api/onboarding/complete', async (c) => {
    const schema = z.object({
      antiInterestsText: z.string().optional(),
      mutedTerms: z.array(z.string()).optional(),
      topics: z
        .array(
          z.object({
            id: z.string().optional(),
            name: z.string().min(TOPIC_NAME_MIN_LENGTH),
            description: z.string(),
            keywords: z.array(z.string()).optional(),
            weight: z
              .number()
              .min(TOPIC_WEIGHT.min)
              .max(TOPIC_WEIGHT.max)
              .optional(),
            lens: z.enum(['auto', 'researcher', 'engineer', 'balanced']).optional(),
            contentMix: contentMixSchema.optional(),
            enabled: z.boolean().optional(),
          })
        )
        .optional(),
    })

    const payload = schema.parse(await c.req.json())

    if (
      payload.topics &&
      payload.topics.length > 0 &&
      !payload.topics.some(
        (t) => t.enabled !== false && t.name.trim().length >= TOPIC_NAME_MIN_LENGTH
      )
    ) {
      return c.json(
        { error: 'Select or add at least one interest topic to continue.' },
        400
      )
    }

    appDb.reconcileOnboardingTopicsAndSources(payload)

    const unfetched = appDb
      .getFetchableSources()
      .filter((s) => !s.lastFetchedAt)
      .map((s) => s.id)

    if (!appDb.syncInProgress && (unfetched.length > 0 || appDb.listTopics().some((t) => t.enabled))) {
      void syncEngine
        .runSync({
          sourceIds: unfetched.length > 0 ? unfetched : undefined,
          forceBriefing: true,
          staged: false,
          runDiscovery: true,
        })
        .catch((err) => {
          console.warn(
            '[Wirecut] Onboarding background sync error:',
            err instanceof Error ? err.message : err
          )
        })
    } else {
      void scheduleRecomputeClusterScores(appDb).catch((err) => {
        console.warn(
          '[Wirecut] Onboarding score recompute failed:',
          err instanceof Error ? err.message : err
        )
      })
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

  app.post('/api/ranking-model/reset', (c) => {
    appDb.resetRankingModel()
    void scheduleRecomputeClusterScores(appDb).catch((err) => {
      console.warn('[Wirecut] Ranking model reset rescore failed:', err)
    })
    return c.json({ rankingModel: getRankingModelState(appDb) })
  })

  app.post('/api/ranking-model/cross-encode', async (c) => {
    void runCrossEncoderBackgroundPass(appDb, CROSS_ENCODER_BG_MAX_PAIRS).catch(
      (err) => {
        if (
          !(err instanceof Error) ||
          !err.message.includes('database is not open')
        ) {
          console.warn('[Wirecut] Cross-encoder background pass failed:', err)
        }
      }
    )
    return c.json({ started: true, rankingModel: getRankingModelState(appDb) })
  })

  app.post('/api/embeddings/verify', async (c) => {
    const { model, kind } = z
      .object({
        model: z.string().min(MIN_MODEL_NAME_CHARS).max(MAX_MODEL_NAME_CHARS),
        kind: z.enum(['bi_encoder', 'cross_encoder']).default('bi_encoder'),
      })
      .parse(await c.req.json())

    try {
      if (kind === 'cross_encoder') {
        const verified = await verifyCrossEncoderModel(model)
        const latest = appDb.getProfile()
        const existing = latest.embeddingConfig.savedCrossEncoderModels ?? []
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
            ...latest.embeddingConfig,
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
      const latest = appDb.getProfile()
      const existing = latest.embeddingConfig.savedModels ?? []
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
          ...latest.embeddingConfig,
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
      name: z.string().min(TOPIC_NAME_MIN_LENGTH),
      description: z.string().default(''),
      keywords: z.array(z.string()).optional(),
      weight: z
        .number()
        .min(TOPIC_WEIGHT.min)
        .max(TOPIC_WEIGHT.max)
        .optional(),
      color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
      lens: z.enum(['auto', 'researcher', 'engineer', 'balanced']).optional(),
      contentMix: contentMixSchema.nullable().optional(),
      enabled: z.boolean().optional(),
    })
    const body = schema.parse(await c.req.json())
    const prevTopic = body.id
      ? appDb.listTopics().find((t) => t.id === body.id)
      : undefined
    const topic = appDb.upsertTopic(body)
    const mixOrLensChanged =
      Boolean(prevTopic) &&
      (prevTopic!.lens !== topic.lens ||
        JSON.stringify(prevTopic!.contentMix ?? null) !==
          JSON.stringify(topic.contentMix ?? null))
    if (mixOrLensChanged) {
      await scheduleRecomputeClusterScores(appDb).catch((err) => {
        console.warn('[Wirecut] Topic update rescore failed:', err)
      })
    } else {
      void scheduleRecomputeClusterScores(appDb).catch((err) => {
        console.warn('[Wirecut] Topic update rescore failed:', err)
      })
    }

    // Sync any newly provisioned unfetched sources for this topic or run background discovery
    if (topic.enabled && !appDb.syncInProgress) {
      const unfetchedForTopic = appDb
        .getFetchableSources()
        .filter((s) => s.topicId === topic.id && !s.lastFetchedAt)
        .map((s) => s.id)
      if (unfetchedForTopic.length > 0) {
        void syncEngine
          .runSync({
            sourceIds: unfetchedForTopic,
            staged: false,
            runDiscovery: true,
          })
          .catch((err) => {
            if (
              !(err instanceof Error) ||
              !err.message.includes('database is not open')
            ) {
              console.warn('[Wirecut] Topic background sync failed:', err)
            }
          })
      } else {
        void syncEngine.runBackgroundDiscoveryPass().catch((err) => {
          console.warn('[Wirecut] Topic background discovery failed:', err)
        })
      }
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

  app.delete('/api/topics/:id', (c) => {
    appDb.deleteTopic(c.req.param('id'))
    void scheduleRecomputeClusterScores(appDb).catch((err) => {
      console.warn('[Wirecut] Topic delete rescore failed:', err)
    })
    return c.json({
      topics: appDb.listTopics(),
      sources: appDb.listSources(),
    })
  })

  // Interactive AI Topic Profile Architect
  app.post('/api/topics/coach', async (c) => {
    const schema = z.object({
      messages: z
        .array(
          z.object({
            role: z.enum(['user', 'assistant']),
            content: z.string().trim().min(1).max(MAX_COACH_MESSAGE_CHARS),
          })
        )
        .min(1)
        .max(MAX_COACH_MESSAGES),
      model: z.string().trim().max(MAX_MODEL_NAME_CHARS).optional(),
    })
    const input = schema.parse(await c.req.json())
    try {
      const result = await runTopicCoach(appDb, input)
      return c.json(result)
    } catch (err) {
      return c.json(
        {
          error:
            err instanceof Error
              ? err.message
              : 'Topic coach failed. Check your LLM API key and try again.',
        },
        400
      )
    }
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
      .object({
        opmlXml: z.string().min(MIN_OPML_XML_CHARS).max(MAX_OPML_XML_CHARS),
      })
      .parse(await c.req.json())

    let parsedFeeds: ReturnType<typeof parseOpmlFeeds>
    try {
      parsedFeeds = parseOpmlFeeds(opmlXml)
    } catch (err) {
      return c.json(
        {
          error:
            err instanceof Error
              ? `Invalid OPML XML: ${err.message}`
              : 'Could not parse OPML XML.',
        },
        400
      )
    }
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
      const safeSiteUrl =
        feed.htmlUrl && /^https?:\/\//i.test(feed.htmlUrl.trim())
          ? feed.htmlUrl.trim()
          : feed.xmlUrl

      const created = appDb.upsertSource({
        connectorType: 'rss',
        name: feed.title,
        urlOrQuery: feed.xmlUrl,
        siteUrl: safeSiteUrl,
        topicId: matchedTopicId,
        status: 'active',
        staged: false,
      })
      importedSourceIds.push(created.id)
      existingUrls.add(normalizedKey)
      imported += 1
    }

    let syncing = false
    if (importedSourceIds.length > 0) {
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
      .object({ url: z.string().min(MIN_DISCOVER_URL_CHARS) })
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
      maxNew: MANUAL_DISCOVERY_MAX_NEW,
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

  // List curated + live models available for the active or candidate LLM provider
  app.post('/api/llm/models', async (c) => {
    const schema = z.object({
      provider: z
        .enum([
          'none',
          'gemini',
          'openai',
          'anthropic',
          'openrouter',
          'perplexity',
          'cheaperinference',
          'ollama',
        ])
        .optional(),
      apiKey: z.string().max(API_CREDENTIAL_MAX_LENGTH).optional(),
      baseUrl: z.string().max(API_CREDENTIAL_MAX_LENGTH).optional(),
    })
    const input = schema.parse(await c.req.json().catch(() => ({})))
    const saved = appDb.getProfile().llmConfig
    const provider = input.provider ?? saved.provider
    const sameProvider = provider === saved.provider
    const apiKey =
      input.apiKey !== undefined && input.apiKey.trim().length > 0
        ? input.apiKey.trim()
        : sameProvider
        ? saved.apiKey
        : ''
    const baseUrl =
      input.baseUrl !== undefined
        ? input.baseUrl.trim() || undefined
        : sameProvider
        ? saved.baseUrl
        : undefined

    if (baseUrl && provider !== 'ollama') {
      try {
        await assertSafeOutboundUrl(baseUrl)
      } catch (err) {
        return c.json(
          {
            error:
              err instanceof Error
                ? err.message
                : 'Invalid or blocked LLM base URL.',
          },
          400
        )
      }
    }

    const res = await listAvailableLlmModels({
      provider,
      apiKey,
      model: sameProvider ? saved.model : '',
      baseUrl,
      webSearchEnabled: saved.webSearchEnabled,
    })
    return c.json(res)
  })

  // Deep Web-Search LLM Source Scout + Local Verification Audit
  app.post('/api/sources/scout', async (c) => {
    const schema = z.object({
      topicId: z.string().nullable().optional(),
      depth: z.enum(['fast', 'deep']).optional(),
      includeTasteHistory: z.boolean().optional(),
      steeringNote: z.string().max(MAX_STEERING_NOTE_CHARS).optional(),
      model: z.string().trim().max(MAX_MODEL_NAME_CHARS).optional(),
    })
    const input = schema.parse(await c.req.json().catch(() => ({})))
    try {
      const result = await runWebSearchScout(appDb, input)
      return c.json(result)
    } catch (err) {
      return c.json(
        {
          error:
            err instanceof Error
              ? err.message
              : 'Source scouting failed. Check your LLM API key and try again.',
        },
        400
      )
    }
  })

  app.post('/api/sources/scout/apply', async (c) => {
    const schema = z.object({
      sources: z
        .array(
          z.object({
            connectorType: z.enum([
              'rss',
              'hackernews',
              'lobsters',
              'reddit',
              'github',
              'bluesky',
              'arxiv',
            ]),
            name: z.string().min(1).max(MAX_SOURCE_NAME_CHARS),
            urlOrQuery: z.string().min(1).max(MAX_SOURCE_URL_CHARS),
            siteUrl: z.string().max(MAX_SOURCE_URL_CHARS).default(''),
            topicId: z.string().nullable(),
            status: z.enum(['active', 'trial', 'pinned']).default('active'),
            scoutMeta: z.object({
              epistemicRole: z.enum([
                'primary_practitioner',
                'research_frontier',
                'skeptic_contrarian',
                'artifact_stream',
              ]),
              rationale: z.string().max(MAX_SCOUT_RATIONALE_CHARS),
              blindspotCovered: z.string().max(MAX_SCOUT_META_NOTE_CHARS),
              knownBias: z.string().max(MAX_SCOUT_META_NOTE_CHARS),
              verifiedPostsPerMonth: z.number().nullable().optional(),
              verifiedAvgWords: z.number().nullable().optional(),
              scoutedForTopics: z
                .array(z.string().max(MAX_SCOUT_TOPIC_NAME_CHARS))
                .max(MAX_SCOUT_TOPIC_LIST)
                .optional(),
              scoutedAt: z.string().max(MAX_ISO_TIMESTAMP_CHARS),
            }),
          })
        )
        .max(MAX_SCOUT_APPLY_BATCH),
      muteSourceIds: z.array(z.string()).max(MAX_SCOUT_APPLY_BATCH).optional(),
    })

    const input = schema.parse(await c.req.json())

    // Validate all RSS feed URLs against SSRF guard before mutating DB
    for (const item of input.sources) {
      if (item.connectorType === 'rss') {
        try {
          await assertSafeOutboundUrl(item.urlOrQuery)
        } catch (err) {
          return c.json(
            {
              error: `Blocked unsafe feed URL for "${item.name}": ${
                err instanceof Error ? err.message : 'invalid URL'
              }`,
            },
            400
          )
        }
      }
    }

    const added: Array<{ id: string; name: string }> = []
    for (const item of input.sources) {
      const safeSiteUrl =
        item.siteUrl && /^https?:\/\//i.test(item.siteUrl.trim())
          ? item.siteUrl.trim()
          : item.urlOrQuery
      const saved = appDb.upsertSource({
        connectorType: item.connectorType,
        name: item.name,
        urlOrQuery: item.urlOrQuery,
        siteUrl: safeSiteUrl,
        topicId: item.topicId,
        status: item.status,
        trustScore:
          item.status === 'pinned'
            ? SOURCE_TRUST.pinned
            : item.status === 'active'
            ? SOURCE_TRUST.active
            : SOURCE_TRUST.trial,
        discoveryReason: `AI Web Scout (${item.scoutMeta.epistemicRole.replace('_', ' ')}): ${item.scoutMeta.blindspotCovered}`,
        scoutMeta: item.scoutMeta,
        staged: false,
      })
      added.push({ id: saved.id, name: saved.name })
    }

    let mutedCount = 0
    for (const muteId of input.muteSourceIds ?? []) {
      const updated = appDb.updateSourceStatus(muteId, 'muted')
      if (updated) mutedCount += 1
    }

    if (added.length > 0) {
      void syncEngine
        .runSync({
          sourceIds: added.map((a) => a.id),
          staged: false,
          runDiscovery: false,
        })
        .catch((err) => {
          if (
            !(err instanceof Error) ||
            !err.message.includes('database is not open')
          ) {
            console.warn('[Wirecut] Scout apply background sync failed:', err)
          }
        })
    } else if (mutedCount > 0) {
      void scheduleRecomputeClusterScores(appDb).catch(() => null)
    }

    return c.json({
      addedCount: added.length,
      mutedCount,
      syncing: added.length > 0,
      sources: appDb.listSources(),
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

    if (input.connectorType === 'rss') {
      try {
        await assertSafeOutboundUrl(input.urlOrQuery)
      } catch (err) {
        return c.json(
          {
            error:
              err instanceof Error
                ? err.message
                : 'Invalid or blocked RSS feed URL.',
          },
          400
        )
      }
    }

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
    if (!updated) return c.json({ error: 'Source not found' }, 404)
    void scheduleRecomputeClusterScores(appDb).catch((err) => {
      console.warn('[Wirecut] Source status rescore failed:', err)
    })
    return c.json({ source: updated, sources: appDb.listSources() })
  })

  app.delete('/api/sources/:id', (c) => {
    appDb.deleteSource(c.req.param('id'))
    void scheduleRecomputeClusterScores(appDb).catch((err) => {
      console.warn('[Wirecut] Source delete rescore failed:', err)
    })
    return c.json({ sources: appDb.listSources() })
  })

  const buildTopicContentMixes = (): Map<string, TopicContentMix> => {
    const mixes = new Map<string, TopicContentMix>()
    for (const t of appDb.listTopics()) {
      if (!t.enabled) continue
      mixes.set(t.id, compileTopicIntent(t).contentMix)
    }
    return mixes
  }

  const buildStreamRerankContext = (
    profile: UserProfile,
    clusterIds: string[],
    skipExploration: boolean,
    explorationMode: NonNullable<UserProfile['uiPrefs']['explorationMode']>
  ) => {
    const effCfg = resolveEffectiveEmbeddingConfig(
      profile.embeddingConfig,
      profile.llmConfig
    )
    const modelId = getEmbeddingModelId(effCfg)
    const positiveEntries =
      !skipExploration && explorationMode !== 'off'
        ? appDb.getPositiveFeedbackEntries(POSITIVE_TASTE_HISTORY_LIMIT)
        : []
    const vectors = appDb.getEmbeddingsForClusterIds(
      [...clusterIds, ...positiveEntries.map((e) => e.id)],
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
    return { vectors, positiveCentroids, sourceInteractionCounts }
  }

  // Stream & Briefing Queries
  app.get('/api/stream', (c) => {
    const topicId = c.req.query('topicId') || undefined
    const connectorType = (c.req.query('connectorType') || undefined) as
      | ConnectorType
      | undefined
    const rawContentKind = c.req.query('contentKind') || undefined
    const contentKind =
      rawContentKind && contentKindEnum.safeParse(rawContentKind).success
        ? (rawContentKind as ContentKind)
        : undefined
    const sourceId = c.req.query('sourceId') || undefined
    const savedOnly = c.req.query('savedOnly') === 'true'
    const unreadOnly = c.req.query('unreadOnly') === 'true'
    const showGated = c.req.query('showGated') === 'true'
    const searchQuery = c.req.query('q') || undefined
    const rawMinScore = c.req.query('minScore')
    const parsedMinScore =
      rawMinScore !== undefined && rawMinScore !== '' ? Number(rawMinScore) : undefined
    const minScore =
      parsedMinScore !== undefined && Number.isFinite(parsedMinScore)
        ? parsedMinScore
        : undefined
    const rawLimit = Number(c.req.query('limit'))
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(STREAM_MAX_LIMIT, Math.floor(rawLimit)))
      : STREAM_DEFAULT_LIMIT
    const rawOffset = Number(c.req.query('offset'))
    const offset = Number.isFinite(rawOffset)
      ? Math.max(0, Math.floor(rawOffset))
      : 0

    const profile = appDb.getProfile()
    const diversityMode = profile.uiPrefs.diversityMode ?? 'balanced'
    const explorationMode = profile.uiPrefs.explorationMode ?? 'low'
    const skipExploration = Boolean(
      sourceId || savedOnly || searchQuery || showGated || contentKind
    )
    const shouldRerank =
      !savedOnly &&
      !searchQuery &&
      offset === 0 &&
      (diversityMode !== 'off' || (!skipExploration && explorationMode !== 'off'))

    const fetchLimit =
      shouldRerank || contentKind
        ? Math.min(
            RERANK_POOL_MAX,
            Math.max(limit * RERANK_POOL_MULTIPLIER, RERANK_POOL_MIN)
          )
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

    if (contentKind) {
      clusters = clusters.filter((item) => item.contentKind === contentKind)
    }

    // In unfiltered multi-topic streams, ensure slower-cadence active topics
    // have candidate representation in Stage 3 diversification even when other topics publish daily.
    if (
      shouldRerank &&
      !topicId &&
      !sourceId &&
      !connectorType &&
      !showGated
    ) {
      const enabledTopics = appDb.listTopics().filter((t) => t.enabled)
      if (enabledTopics.length > 1) {
        const countsByTopic = new Map<string, number>()
        const seenIds = new Set<string>()
        for (const item of clusters) {
          seenIds.add(item.id)
          if (item.primaryTopicId) {
            countsByTopic.set(
              item.primaryTopicId,
              (countsByTopic.get(item.primaryTopicId) ?? 0) + 1
            )
          }
        }
        const perTopicShare = Math.ceil(limit / enabledTopics.length)
        for (const t of enabledTopics) {
          if ((countsByTopic.get(t.id) ?? 0) >= perTopicShare) continue
          const extra = appDb.queryClusters({
            topicId: t.id,
            unreadOnly,
            minScore,
            limit: perTopicShare,
            offset: 0,
          })
          for (const ex of extra) {
            if (contentKind && ex.contentKind !== contentKind) continue
            if (!seenIds.has(ex.id)) {
              seenIds.add(ex.id)
              clusters.push(ex)
            }
          }
        }
      }
    }

    if (shouldRerank && clusters.length > 1) {
      const { vectors, positiveCentroids, sourceInteractionCounts } =
        buildStreamRerankContext(
          profile,
          clusters.map((item) => item.id),
          skipExploration,
          explorationMode
        )

      clusters = diversifyClusters(clusters, vectors, {
        limit,
        mode: diversityMode,
        explorationMode,
        skipTopicDiversity: Boolean(topicId),
        skipSourceDiversity: Boolean(sourceId),
        skipConnectorDiversity: Boolean(connectorType),
        skipExploration,
        topicContentMixes: contentKind ? undefined : buildTopicContentMixes(),
        positiveCentroids,
        sourceInteractionCounts,
      })
    } else if (contentKind) {
      clusters = clusters.slice(0, limit)
    }

    return c.json({
      clusters,
      stagedSummary: appDb.getStagedSummary(),
    })
  })

  // Endless Stream loader: flushes staged items, paginates DB, and digs deeper into HN/ArXiv archives on the fly
  app.post('/api/stream/load-more', async (c) => {
    const loadMoreSchema = z.object({
      topicId: z.string().optional(),
      connectorType: z
        .enum([
          'rss',
          'hackernews',
          'lobsters',
          'reddit',
          'github',
          'bluesky',
          'arxiv',
        ])
        .optional(),
      contentKind: contentKindEnum.optional(),
      sourceId: z.string().optional(),
      unreadOnly: z.boolean().optional(),
      showGated: z.boolean().optional(),
      q: z.string().optional(),
      excludeIds: z.array(z.string()).max(LOAD_MORE_MAX_EXCLUDES).optional(),
    })
    const body = loadMoreSchema.parse(await c.req.json().catch(() => ({})))

    const excludeList = body.excludeIds ?? []
    const excludeSet = new Set<string>(excludeList)

    // 1. Promote any staged background discoveries immediately into the live stream
    if (appDb.getStagedSummary().stagedClustersCount > 0) {
      appDb.flushStagedContent()
    }

    const profile = appDb.getProfile()
    const diversityMode = profile.uiPrefs.diversityMode ?? 'balanced'
    const explorationMode = profile.uiPrefs.explorationMode ?? 'low'
    const skipExploration = Boolean(
      body.sourceId || body.q || body.showGated || body.contentKind
    )
    const shouldRerank =
      !body.q &&
      (diversityMode !== 'off' || (!skipExploration && explorationMode !== 'off'))

    const fetchFreshBatch = () => {
      const scanLimit = body.contentKind
        ? Math.max(excludeSet.size + LOAD_MORE_POOL_BUFFER * 4, 400)
        : excludeSet.size + LOAD_MORE_POOL_BUFFER
      const pool = appDb.queryClusters({
        topicId: body.topicId || undefined,
        connectorType: body.connectorType || undefined,
        sourceId: body.sourceId || undefined,
        unreadOnly: Boolean(body.unreadOnly),
        includeGated: Boolean(body.showGated),
        searchQuery: body.q || undefined,
        limit: scanLimit,
        offset: 0,
      })
      const remaining = pool.filter(
        (item) =>
          !excludeSet.has(item.id) &&
          (!body.contentKind || item.contentKind === body.contentKind)
      )
      if (!shouldRerank || remaining.length <= 1) {
        return remaining.slice(0, LOAD_MORE_PAGE_SIZE)
      }

      const tailIds = excludeList.slice(-LOAD_MORE_SEED_TAIL)
      const seedWindow =
        tailIds.length > 0
          ? appDb.queryClusters({
              clusterIds: tailIds,
              includeGated: true,
              includeStaged: true,
              hideDownvoted: false,
            })
          : []

      const candidates = remaining.slice(0, LOAD_MORE_CANDIDATE_CAP)
      const { vectors, positiveCentroids, sourceInteractionCounts } =
        buildStreamRerankContext(
          profile,
          [...seedWindow.map((s) => s.id), ...candidates.map((x) => x.id)],
          skipExploration,
          explorationMode
        )

      return diversifyClusters(candidates, vectors, {
        limit: LOAD_MORE_PAGE_SIZE,
        mode: diversityMode,
        explorationMode,
        skipTopicDiversity: Boolean(body.topicId),
        skipSourceDiversity: Boolean(body.sourceId),
        skipConnectorDiversity: Boolean(body.connectorType),
        skipExploration,
        topicContentMixes: body.contentKind
          ? undefined
          : buildTopicContentMixes(),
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
    if (
      supportsDeepArchive &&
      nextClusters.length < STREAM_LOAD_MORE_MIN_THRESHOLD &&
      !body.q
    ) {
      const deep = await digDeeperForStream(appDb, {
        topicId: body.topicId || undefined,
        connectorType: body.connectorType || undefined,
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
    await scheduleRecomputeClusterScores(appDb)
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
        clusterIds: z.array(z.string().min(1)).max(IMPRESSION_BATCH_MAX),
      })
      .parse(await c.req.json())

    const res = appDb.recordImpressions(clusterIds)
    if (res.fatigued > 0) {
      void scheduleRecomputeClusterScores(appDb).catch((err) => {
        if (
          !(err instanceof Error) ||
          !err.message.includes('database is not open')
        ) {
          console.warn('[Wirecut] Impressions score recompute failed:', err)
        }
      })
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
    void scheduleRecomputeClusterScores(appDb).catch((err) => {
      if (
        !(err instanceof Error) ||
        !err.message.includes('database is not open')
      ) {
        console.warn('[Wirecut] Interaction score recompute failed:', err)
      }
    })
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

    const rawMetaRows = appDb.db
      .prepare('SELECT raw_meta_json FROM items WHERE cluster_id = ?')
      .all(id) as Array<{ raw_meta_json: string | null }>
    const rawMetas: Array<Record<string, unknown>> = []
    for (const row of rawMetaRows) {
      if (!row.raw_meta_json) continue
      try {
        const parsed = JSON.parse(row.raw_meta_json)
        if (parsed && typeof parsed === 'object') {
          rawMetas.push(parsed as Record<string, unknown>)
        }
      } catch {
        // ignore malformed metadata
      }
    }

    const extracted = await extractCleanArticleAndDiscussions(cluster, rawMetas)
    appDb.saveCachedArticle(extracted)
    // Refresh embedding & scores asynchronously with the newly extracted clean article lead
    void scheduleRecomputeClusterScores(appDb).catch((err) => {
      if (
        !(err instanceof Error) ||
        !err.message.includes('database is not open')
      ) {
        console.warn('[Wirecut] Reader extraction score recompute failed:', err)
      }
    })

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
      limit: SYNDICATION_FEED_LIMIT,
    })
    const origin = new URL(c.req.url).origin
    const xml = buildCuratedRssXml(clusters, origin)
    return c.body(xml, 200, {
      'Content-Type': 'application/rss+xml; charset=utf-8',
    })
  })

  // Serve built SPA in production mode (works regardless of process.cwd() on Linux/Windows/Electron)
  const distDir = path.resolve(
    options.staticDir ??
      (fs.existsSync(path.resolve(process.cwd(), 'web', 'dist'))
        ? path.resolve(process.cwd(), 'web', 'dist')
        : path.resolve(import.meta.dirname, '..', 'web', 'dist'))
  )
  const indexHtmlPath = path.join(distDir, 'index.html')
  if (fs.existsSync(indexHtmlPath)) {
    const MIME_TYPES: Record<string, string> = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.mjs': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.ico': 'image/x-icon',
      '.woff': 'font/woff',
      '.woff2': 'font/woff2',
      '.txt': 'text/plain; charset=utf-8',
    }
    const cachedIndexHtml = fs.readFileSync(indexHtmlPath, 'utf-8')

    app.get('*', (c, next) => {
      const reqPath = c.req.path
      if (reqPath.startsWith('/api/') || reqPath === '/healthz' || reqPath === '/feed.xml') {
        return next()
      }
      let decodedPath: string
      try {
        decodedPath = decodeURIComponent(reqPath)
      } catch {
        return c.text('Bad Request', 400)
      }
      const normalized = decodedPath.replace(/^\/+/, '')
      if (normalized && !normalized.includes('\0')) {
        const candidate = path.resolve(distDir, normalized)
        if (
          (candidate === distDir || candidate.startsWith(`${distDir}${path.sep}`)) &&
          fs.existsSync(candidate) &&
          fs.statSync(candidate).isFile()
        ) {
          const ext = path.extname(candidate).toLowerCase()
          const contentType = MIME_TYPES[ext] ?? 'application/octet-stream'
          const buf = fs.readFileSync(candidate)
          return c.body(buf, 200, {
            'Content-Type': contentType,
            ...(normalized.startsWith('assets/')
              ? {
                  'Cache-Control': `public, max-age=${STATIC_ASSET_MAX_AGE_SEC}, immutable`,
                }
              : {}),
          })
        }
      }
      return c.html(cachedIndexHtml)
    })
  }

  return { app, appDb, syncEngine }
}

export interface RunningWirecutServer {
  port: number
  hostname: string
  url: string
  appDb: AppDatabase
  syncEngine: SyncEngine
  close: () => Promise<void>
}

export async function startWirecutServer(opts: {
  port?: number
  hostname?: string
  dbPath?: string
  staticDir?: string
  startBackgroundLoop?: boolean
} = {}): Promise<RunningWirecutServer> {
  const port = opts.port ?? Number(process.env.PORT || DEFAULT_PORT)
  const hostname = opts.hostname ?? process.env.HOST ?? '127.0.0.1'
  const appDb = new AppDatabase(opts.dbPath)
  const { app, syncEngine } = createServerApp(appDb, {
    staticDir: opts.staticDir,
  })

  return new Promise<RunningWirecutServer>((resolve, reject) => {
    const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
      if (opts.startBackgroundLoop !== false) {
        syncEngine.startBackgroundLoop()
      }
      const boundPort = info.port
      const url = `http://${hostname}:${boundPort}`
      console.log(`[Wirecut] Server listening on ${url}`)
      let closed = false
      resolve({
        port: boundPort,
        hostname,
        url,
        appDb,
        syncEngine,
        close: () =>
          new Promise<void>((resClose) => {
            if (closed) {
              resClose()
              return
            }
            closed = true
            syncEngine.stop()
            const forceTimer = setTimeout(() => {
              try {
                appDb.db.close()
              } catch {
                // ignore
              }
              resClose()
            }, SHUTDOWN_FORCE_EXIT_MS)
            forceTimer.unref()
            server.close(() => {
              clearTimeout(forceTimer)
              try {
                appDb.db.close()
              } catch {
                // already closed
              }
              resClose()
            })
            const closable = server as unknown as {
              closeIdleConnections?: () => void
              closeAllConnections?: () => void
            }
            closable.closeIdleConnections?.()
            closable.closeAllConnections?.()
          }),
      })
    })
    server.once('error', (err) => {
      syncEngine.stop()
      try {
        appDb.db.close()
      } catch {
        // ignore
      }
      reject(err)
    })
  })
}

// Start HTTP server if executed directly via Node.js CLI (not inside Electron)
const isMain =
  !process.versions.electron &&
  Boolean(process.argv[1]) &&
  (import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href ||
    process.argv[1].replace(/\\/g, '/').endsWith('server/index.ts'))

if (isMain) {
  const port = Number(process.env.PORT || DEFAULT_PORT)
  const hostname = process.env.HOST ?? '0.0.0.0'
  void startWirecutServer({ port, hostname })
    .then((running) => {
      let shuttingDown = false
      const shutdown = (signal: string) => {
        if (shuttingDown) return
        shuttingDown = true
        console.log(`[Wirecut] Received ${signal}, shutting down cleanly…`)
        void running.close().finally(() => {
          process.exit(0)
        })
      }

      process.on('SIGTERM', () => shutdown('SIGTERM'))
      process.on('SIGINT', () => shutdown('SIGINT'))
    })
    .catch((err) => {
      console.error('[Wirecut] Fatal startup error:', err)
      process.exit(1)
    })
}
