import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  ADAPTIVE_GATE_Z,
  BRIEFING_ITEMS,
  DEFAULT_LLM_MODELS,
  IMPRESSION_BATCH_MAX,
  IMPRESSION_FATIGUE_MIN_VIEWS,
  MIN_LEXICAL_TERM_CHARS,
  MS_PER_DAY,
  POSITIVE_TASTE_HISTORY_LIMIT,
  READING_WPM,
  SOURCE_TRUST,
  SYNC_INTERVAL_MINUTES,
  TOPIC_WEIGHT,
} from '../../shared/constants.ts'
import type {
  BriefingEdition,
  CleanArticleResponse,
  ClusterSourceBadge,
  ConnectorType,
  ContentKind,
  EmbeddingConfig,
  FeedbackValue,
  ReaderLens,
  ResolvedReaderLens,
  SignalBadge,
  Source,
  SourceScoutMeta,
  SourceStats,
  SourceStatus,
  StagedSummary,
  StoryCluster,
  Topic,
  TopicContentMix,
  UserProfile,
} from '../../shared/types.ts'
import { DEFAULT_CROSS_ENCODER_MODEL } from '../embeddings/crossEncoder.ts'
import {
  DEFAULT_LOCAL_EMBEDDING_MODEL,
  deserializeVector,
  getLocalFallbackEmbeddingModelId,
  serializeVector,
} from '../embeddings/provider.ts'
import {
  buildClusterSignalBadges,
  classifyClusterContentKind,
  extractClusterSignals,
  type RawItemSignalRow,
} from '../pipeline/signals.ts'
import { compileTopicIntent } from '../pipeline/topicCompiler.ts'
import {
  CLEAN_SOURCE_CATALOG,
  DEFAULT_ANTI_INTERESTS,
  DEFAULT_MUTED_TERMS,
  GENERIC_BROAD_TAGS,
  STARTER_TOPICS,
} from './catalog.ts'

const SQLITE_BUSY_TIMEOUT_MS = 5000
const LEGACY_GATE_MIGRATION = {
  minOldCosine: 0.2,
  maxOldCosine: 0.6,
  defaultOldCosine: 0.34,
  cosineToZScale: 5,
  defaultEps: 1e-4,
} as const
const CATALOG_PROVISIONING = {
  facetOverlapWeight: 3,
  narrowResearchCap: 5,
  minLinkedBeforeFallback: 2,
  fallbackMaxTerms: 3,
} as const
const DEFAULT_IMPRESSION_COOLDOWN_MINUTES = 10
const DEFAULT_CLUSTER_QUERY_LIMIT = 60
const DEFAULT_PROBED_DOMAIN_TTL_DAYS = 7
const MS_PER_MINUTE = 60 * 1000
const SCORE_PRECISION_DECIMALS = 4
const FINAL_SCORE_DECIMALS = 2
const SOURCE_LIFECYCLE = {
  zeroEngagementMinItems: 25,
  zeroEngagementDecayStep: 0.04,
  zeroEngagementTrustFloor: 0.15,
  errorStreakDecayLimit: 4,
  errorDecayTrustCap: 0.2,
  promotionMinPositiveSignals: 2,
  minActiveTrust: 0.05,
  maxTrust: 1.0,
} as const
const TRUST_DELTA = {
  open: 0.015,
  save: 0.06,
  upvote: 0.08,
  downvote: 0.12,
} as const
const TOPIC_WEIGHT_DELTA = {
  upvote: 0.04,
  downvote: 0.03,
} as const
const SCOUT_FEEDBACK_LIMITS = {
  positiveScan: 40,
  positiveMax: 15,
  negativeMax: 10,
  titleMaxChars: 140,
} as const
const EXTRACT_KEYWORD_MIN_CHARS = 3
const EXTRACT_KEYWORD_MAX_COUNT = 14
const FTS_MAX_TOKENS = 10

export class AppDatabase {
  public readonly db: DatabaseSync
  public syncInProgress = false
  private txDepth = 0

  constructor(dbPath?: string) {
    const legacyDbPath = path.resolve(process.cwd(), 'data', 'signal-feed.db')
    const defaultDbPath = fs.existsSync(legacyDbPath)
      ? legacyDbPath
      : path.resolve(process.cwd(), 'data', 'wirecut.db')
    const resolved =
      dbPath ??
      process.env.WIRECUT_DB ??
      process.env.SIGNAL_FEED_DB ??
      defaultDbPath

    if (resolved !== ':memory:') {
      fs.mkdirSync(path.dirname(resolved), { recursive: true })
    }

    this.db = new DatabaseSync(resolved)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};
    `)
    this.migrate()
    this.transaction(() => {
      this.ensureSeeded()
      this.reconcileCompiledResearchSources()
    })
  }

  public transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      this.txDepth += 1
      try {
        return fn()
      } finally {
        this.txDepth -= 1
      }
    }
    this.db.exec('BEGIN IMMEDIATE')
    this.txDepth = 1
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    } finally {
      this.txDepth = 0
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS profile (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        onboarding_completed INTEGER NOT NULL DEFAULT 0,
        anti_interests_text TEXT NOT NULL DEFAULT '',
        muted_terms_json TEXT NOT NULL DEFAULT '[]',
        briefing_schedule_json TEXT NOT NULL DEFAULT '{}',
        llm_config_json TEXT NOT NULL DEFAULT '{}',
        ui_prefs_json TEXT NOT NULL DEFAULT '{}',
        last_sync_at TEXT
      );

      CREATE TABLE IF NOT EXISTS topics (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        keywords_json TEXT NOT NULL DEFAULT '[]',
        weight REAL NOT NULL DEFAULT ${TOPIC_WEIGHT.default},
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY,
        connector_type TEXT NOT NULL,
        name TEXT NOT NULL,
        url_or_query TEXT NOT NULL,
        site_url TEXT NOT NULL,
        topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL,
        status TEXT NOT NULL DEFAULT 'trial',
        trust_score REAL NOT NULL DEFAULT ${SOURCE_TRUST.trial},
        etag TEXT,
        last_modified TEXT,
        last_fetched_at TEXT,
        error_streak INTEGER NOT NULL DEFAULT 0,
        stats_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        UNIQUE(connector_type, url_or_query)
      );

      CREATE TABLE IF NOT EXISTS clusters (
        id TEXT PRIMARY KEY,
        canonical_url TEXT NOT NULL UNIQUE,
        representative_title TEXT NOT NULL,
        author TEXT,
        snippet TEXT NOT NULL DEFAULT '',
        summary_takeaway TEXT,
        why_it_matters TEXT,
        primary_topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL,
        tier1_score REAL NOT NULL DEFAULT 0,
        final_score REAL NOT NULL DEFAULT 0,
        source_count INTEGER NOT NULL DEFAULT 1,
        discussion_points INTEGER NOT NULL DEFAULT 0,
        comment_count INTEGER NOT NULL DEFAULT 0,
        first_seen_at TEXT NOT NULL,
        published_at TEXT NOT NULL,
        read_at TEXT,
        saved_at TEXT,
        feedback INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_clusters_final_score ON clusters(final_score DESC);
      CREATE INDEX IF NOT EXISTS idx_clusters_published_at ON clusters(published_at DESC);
      CREATE INDEX IF NOT EXISTS idx_clusters_topic ON clusters(primary_topic_id);

      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        cluster_id TEXT NOT NULL REFERENCES clusters(id) ON DELETE CASCADE,
        source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        external_id TEXT NOT NULL,
        url TEXT NOT NULL,
        canonical_url TEXT NOT NULL,
        title TEXT NOT NULL,
        author TEXT,
        snippet TEXT NOT NULL DEFAULT '',
        published_at TEXT NOT NULL,
        comments_url TEXT,
        score_points INTEGER NOT NULL DEFAULT 0,
        comment_count INTEGER NOT NULL DEFAULT 0,
        raw_meta_json TEXT NOT NULL DEFAULT '{}',
        UNIQUE(source_id, external_id)
      );

      CREATE INDEX IF NOT EXISTS idx_items_cluster ON items(cluster_id);
      CREATE INDEX IF NOT EXISTS idx_items_canonical ON items(canonical_url);

      CREATE VIRTUAL TABLE IF NOT EXISTS clusters_fts USING fts5(
        cluster_id UNINDEXED,
        title,
        snippet,
        author,
        tokenize = 'porter unicode61'
      );

      CREATE TABLE IF NOT EXISTS articles_cache (
        cluster_id TEXT PRIMARY KEY REFERENCES clusters(id) ON DELETE CASCADE,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        byline TEXT,
        site_name TEXT,
        clean_html TEXT NOT NULL,
        excerpt TEXT,
        word_count INTEGER NOT NULL DEFAULT 0,
        extraction_fallback INTEGER NOT NULL DEFAULT 0,
        discussions_json TEXT NOT NULL DEFAULT '[]',
        extracted_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS briefings (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        generated_at TEXT NOT NULL,
        used_llm INTEGER NOT NULL DEFAULT 0,
        overview_markdown TEXT NOT NULL DEFAULT '',
        cluster_ids_json TEXT NOT NULL DEFAULT '[]'
      );

      CREATE TABLE IF NOT EXISTS embeddings (
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        vector_blob BLOB NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (entity_type, entity_id, model_id)
      );

      CREATE TABLE IF NOT EXISTS probed_domains (
        host TEXT PRIMARY KEY,
        outcome TEXT NOT NULL,
        probed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cross_encoder_scores (
        topic_id TEXT NOT NULL,
        cluster_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        prob REAL NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (topic_id, cluster_id, model_id)
      );

      CREATE TABLE IF NOT EXISTS ranking_model (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        weights_json TEXT NOT NULL,
        bias REAL NOT NULL DEFAULT 0,
        positive_samples INTEGER NOT NULL DEFAULT 0,
        negative_samples INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)

    this.ensureColumn('profile', 'embedding_config_json', "TEXT NOT NULL DEFAULT '{}'")
    this.ensureColumn(
      'topics',
      'adaptive_threshold',
      `REAL NOT NULL DEFAULT ${ADAPTIVE_GATE_Z.default}`
    )
    this.ensureColumn('topics', 'color', 'TEXT')
    this.ensureColumn('topics', 'lens', "TEXT NOT NULL DEFAULT 'auto'")
    this.ensureColumn('topics', 'content_mix_json', 'TEXT')
    this.ensureColumn('sources', 'discovery_reason', 'TEXT')
    this.ensureColumn('sources', 'scout_meta_json', 'TEXT')
    this.ensureColumn('sources', 'staged', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('clusters', 'semantic_score', 'REAL NOT NULL DEFAULT 0')
    this.ensureColumn('clusters', 'is_gated', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('clusters', 'staged', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('clusters', 'feedback_at', 'TEXT')
    this.ensureColumn('clusters', 'impressions_count', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('clusters', 'last_impressed_at', 'TEXT')
    this.migrateAdaptiveThresholdToZOffset()
    this.deduplicateTopics()
  }

  private migrateAdaptiveThresholdToZOffset(): void {
    const done = this.db
      .prepare("SELECT value FROM schema_meta WHERE key = 'adaptive_threshold_z_v1'")
      .get() as { value: string } | undefined
    if (done) return

    const rows = this.db
      .prepare('SELECT id, adaptive_threshold FROM topics')
      .all() as Array<{ id: string; adaptive_threshold: number }>
    const upd = this.db.prepare(
      'UPDATE topics SET adaptive_threshold = ? WHERE id = ?'
    )
    this.transaction(() => {
      for (const r of rows) {
        const old = Number(r.adaptive_threshold)
        // Map legacy MiniLM cosine thresholds into z-offset [ADAPTIVE_GATE_Z.min, ADAPTIVE_GATE_Z.max]
        let nextZ: number = ADAPTIVE_GATE_Z.default
        if (
          Number.isFinite(old) &&
          old >= LEGACY_GATE_MIGRATION.minOldCosine &&
          old <= LEGACY_GATE_MIGRATION.maxOldCosine
        ) {
          nextZ =
            Math.abs(old - LEGACY_GATE_MIGRATION.defaultOldCosine) <
            LEGACY_GATE_MIGRATION.defaultEps
              ? ADAPTIVE_GATE_Z.default
              : Number(
                  Math.max(
                    ADAPTIVE_GATE_Z.min,
                    Math.min(
                      ADAPTIVE_GATE_Z.max,
                      (old - LEGACY_GATE_MIGRATION.defaultOldCosine) *
                        LEGACY_GATE_MIGRATION.cosineToZScale
                    )
                  ).toFixed(SCORE_PRECISION_DECIMALS)
                )
        }
        upd.run(nextZ, r.id)
      }
      this.db
        .prepare(
          "INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('adaptive_threshold_z_v1', '1')"
        )
        .run()
    })
  }

  private deduplicateTopics(): void {
    const rows = this.db
      .prepare(
        `SELECT id, name, enabled, weight, color, created_at
         FROM topics
         ORDER BY enabled DESC, weight DESC, created_at ASC`
      )
      .all() as Array<{
      id: string
      name: string
      enabled: number
      weight: number
      color: string | null
      created_at: string
    }>

    const keeperByKey = new Map<string, string>()
    const duplicates: Array<{ dupId: string; keeperId: string }> = []

    for (const row of rows) {
      const key = row.name.trim().toLowerCase()
      if (!key) continue
      const existingKeeper = keeperByKey.get(key)
      if (!existingKeeper) {
        keeperByKey.set(key, row.id)
      } else {
        duplicates.push({ dupId: row.id, keeperId: existingKeeper })
      }
    }

    if (duplicates.length === 0) return

    this.transaction(() => {
      const repointSources = this.db.prepare(
        'UPDATE sources SET topic_id = ? WHERE topic_id = ?'
      )
      const repointClusters = this.db.prepare(
        'UPDATE clusters SET primary_topic_id = ? WHERE primary_topic_id = ?'
      )
      const delTopicEmb = this.db.prepare(
        "DELETE FROM embeddings WHERE entity_type = 'topic' AND (entity_id = ? OR entity_id LIKE ?)"
      )
      const delTopicCe = this.db.prepare(
        'DELETE FROM cross_encoder_scores WHERE topic_id = ?'
      )
      const delTopic = this.db.prepare('DELETE FROM topics WHERE id = ?')

      for (const { dupId, keeperId } of duplicates) {
        repointSources.run(keeperId, dupId)
        repointClusters.run(keeperId, dupId)
        delTopicEmb.run(dupId, `${dupId}::facet::%`)
        delTopicCe.run(dupId)
        delTopic.run(dupId)
      }
    })
  }

  /**
   * Idempotent upgrade migration for existing user databases:
   * - Ensures every enabled narrow research topic has its compiled facet-targeted
   *   ArXiv and HN topic-discussion sources provisioned.
   * - Mutes legacy unpinned, unengaged broad firehose catalog sources attached to
   *   narrow research topics so they stop drowning out focused research papers.
   */
  private reconcileCompiledResearchSources(): void {
    const enabledTopics = this.listTopics().filter((t) => t.enabled)
    if (enabledTopics.length === 0) return

    const broadCatalogKeys = new Set(
      CLEAN_SOURCE_CATALOG.filter((e) => e.broad).map(
        (e) => `${e.connectorType}|${e.urlOrQuery}`
      )
    )
    const broadCatalogTagsByKey = new Map(
      CLEAN_SOURCE_CATALOG.filter((e) => e.broad).map((e) => [
        `${e.connectorType}|${e.urlOrQuery}`,
        e.tags,
      ])
    )

    const narrowResearchTopics: Array<{
      topic: Topic
      compiled: ReturnType<typeof compileTopicIntent>
    }> = []
    for (const topic of enabledTopics) {
      const compiled = compileTopicIntent(topic)
      if (compiled.intent === 'research' && compiled.hasNarrowFocus) {
        narrowResearchTopics.push({ topic, compiled })
      }
    }

    if (narrowResearchTopics.length === 0) return

    // Provision any missing compiled facet sources (idempotent via connector_type + url_or_query)
    this.provisionCatalogForTopics(narrowResearchTopics.map((n) => n.topic))

    // Mute legacy unpinned, zero-engagement broad catalog firehoses attached solely to narrow research topics
    const muteStmt = this.db.prepare(
      "UPDATE sources SET status = 'muted' WHERE id = ?"
    )
    for (const { topic, compiled } of narrowResearchTopics) {
      const facetBag = compiled.facets
        .flatMap((f) => [f.raw, ...f.expandedTerms])
        .join(' ')
      const expectedCompiledKeys = new Set(
        compiled.synthesizedSources.map(
          (spec) => `${spec.connectorType}|${spec.urlOrQuery}`
        )
      )
      const linked = this.db
        .prepare(
          "SELECT id, connector_type, url_or_query, status, stats_json, discovery_reason FROM sources WHERE topic_id = ? AND status NOT IN ('pinned', 'muted') AND scout_meta_json IS NULL"
        )
        .all(topic.id) as Array<{
        id: string
        connector_type: string
        url_or_query: string
        status: string
        stats_json: string | null
        discovery_reason: string | null
      }>

      for (const s of linked) {
        const key = `${s.connector_type}|${s.url_or_query}`
        const isLegacyBroad = broadCatalogKeys.has(key)
        const isDeprecatedAiOnlySource =
          s.connector_type === 'arxiv' &&
          (s.url_or_query.startsWith('openreview:') ||
            s.url_or_query.startsWith('openreview-venues:') ||
            s.url_or_query.startsWith('hf:'))
        const isLegacyUnvettedAiArxiv =
          compiled.domain === 'ai_ml' &&
          s.connector_type === 'arxiv' &&
          !s.url_or_query.startsWith('arxiv-vetted:')
        const isLegacyLowSignalHn =
          compiled.domain === 'ai_ml' &&
          s.connector_type === 'hackernews' &&
          s.url_or_query.startsWith('search:')
        const isBloatedProseQuery =
          Boolean(s.discovery_reason) &&
          !expectedCompiledKeys.has(key) &&
          /\b(research\s+papers?|articles?|studies)\s+(on|about|in)\b/i.test(
            s.url_or_query
          )

        if (
          !isLegacyBroad &&
          !isDeprecatedAiOnlySource &&
          !isLegacyUnvettedAiArxiv &&
          !isLegacyLowSignalHn &&
          !isBloatedProseQuery
        ) {
          continue
        }

        // Keep broad catalog source only if a specific (non-generic) catalog tag directly matches a focus facet
        if (isLegacyBroad) {
          const tags = broadCatalogTagsByKey.get(key) ?? []
          if (
            facetBag &&
            tags.some(
              (tag) =>
                !GENERIC_BROAD_TAGS.has(tag.toLowerCase()) &&
                matchesWholePhrase(facetBag, tag)
            )
          ) {
            continue
          }
        }

        try {
          const stats = JSON.parse(s.stats_json ?? '{}') as Partial<SourceStats>
          if (Number(stats.upvotes ?? 0) > 0 || Number(stats.saves ?? 0) > 0) {
            continue
          }
        } catch {
          // treat malformed stats as zero engagement
        }

        muteStmt.run(s.id)
      }
    }
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db
      .prepare(`PRAGMA table_info(${table})`)
      .all() as Array<{ name: string }>
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
    }
  }

  private ensureSeeded(): void {
    const existing = this.db
      .prepare('SELECT id FROM profile WHERE id = 1')
      .get() as { id: number } | undefined
    if (existing) return

    const envProvider = this.detectEnvLlm()

    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO profile (
            id, onboarding_completed, anti_interests_text, muted_terms_json,
            briefing_schedule_json, llm_config_json, ui_prefs_json, last_sync_at
          ) VALUES (1, 0, ?, ?, ?, ?, ?, NULL)`
        )
        .run(
          DEFAULT_ANTI_INTERESTS,
          JSON.stringify(DEFAULT_MUTED_TERMS),
          JSON.stringify({
            syncIntervalMinutes: SYNC_INTERVAL_MINUTES.default,
            briefingTimes: ['08:00', '18:00'],
            maxBriefingItems: BRIEFING_ITEMS.default,
          }),
          JSON.stringify(envProvider),
          JSON.stringify({
            density: 'comfortable',
            theme: 'dark',
          })
        )

      const now = new Date().toISOString()
      const insertedTopics: Topic[] = []

      for (const starter of STARTER_TOPICS) {
        const id = crypto.randomUUID()
        this.db
          .prepare(
            `INSERT INTO topics (id, name, description, keywords_json, weight, enabled, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            starter.name,
            starter.description,
            JSON.stringify(starter.keywords),
            starter.weight,
            starter.defaultEnabled ? 1 : 0,
            now
          )

        if (starter.defaultEnabled) {
          insertedTopics.push({
            id,
            name: starter.name,
            description: starter.description,
            keywords: starter.keywords,
            weight: starter.weight,
            adaptiveThreshold: ADAPTIVE_GATE_Z.default,
            color: null,
            lens: 'auto',
            enabled: true,
            createdAt: now,
          })
        }
      }

      this.provisionCatalogForTopics(insertedTopics)
    })
  }

  private detectEnvLlm() {
    if (process.env.GEMINI_API_KEY) {
      return {
        provider: 'gemini',
        apiKey: process.env.GEMINI_API_KEY,
        model: process.env.GEMINI_MODEL ?? DEFAULT_LLM_MODELS.gemini,
      }
    }
    if (process.env.OPENAI_API_KEY) {
      return {
        provider: 'openai',
        apiKey: process.env.OPENAI_API_KEY,
        model: process.env.OPENAI_MODEL ?? DEFAULT_LLM_MODELS.openai,
      }
    }
    if (process.env.ANTHROPIC_API_KEY) {
      return {
        provider: 'anthropic',
        apiKey: process.env.ANTHROPIC_API_KEY,
        model: process.env.ANTHROPIC_MODEL ?? DEFAULT_LLM_MODELS.anthropic,
      }
    }
    if (process.env.OPENROUTER_API_KEY) {
      return {
        provider: 'openrouter',
        apiKey: process.env.OPENROUTER_API_KEY,
        model: process.env.OPENROUTER_MODEL ?? DEFAULT_LLM_MODELS.openrouter,
      }
    }
    return {
      provider: 'none',
      apiKey: '',
      model: DEFAULT_LLM_MODELS.gemini,
      baseUrl: '',
    }
  }

  private provisionCatalogForTopics(topics: Topic[]): Source[] {
    const activeTopics = topics.filter((t) => t.enabled)
    if (activeTopics.length === 0) return []

    const created: Source[] = []
    const now = new Date().toISOString()
    const compiledByTopic = new Map(
      activeTopics.map((t) => [t.id, compileTopicIntent(t)])
    )

    const insertSourceIfNew = (params: {
      connectorType: ConnectorType
      name: string
      urlOrQuery: string
      siteUrl: string
      topicId: string | null
      status: SourceStatus
      trustScore: number
      discoveryReason?: string
    }): Source | null => {
      const existing = this.db
        .prepare(
          'SELECT id FROM sources WHERE connector_type = ? AND url_or_query = ?'
        )
        .get(params.connectorType, params.urlOrQuery) as
        | { id: string }
        | undefined
      if (existing) return null

      const id = crypto.randomUUID()
      const initialStats: SourceStats = {
        itemsFetched: 0,
        upvotes: 0,
        downvotes: 0,
        saves: 0,
        opens: 0,
        emptySyncs: 0,
      }

      this.db
        .prepare(
          `INSERT INTO sources (
            id, connector_type, name, url_or_query, site_url, topic_id,
            status, trust_score, stats_json, discovery_reason, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          params.connectorType,
          params.name,
          params.urlOrQuery,
          params.siteUrl,
          params.topicId,
          params.status,
          params.trustScore,
          JSON.stringify(initialStats),
          params.discoveryReason ?? null,
          now
        )

      return this.getSourceById(id)
    }

    // 1. Provision high-precision compiled sources per topic (ArXiv facet queries, HN topic discussions)
    for (const topic of activeTopics) {
      const compiled = compiledByTopic.get(topic.id)!
      for (const spec of compiled.synthesizedSources) {
        const added = insertSourceIfNew({
          connectorType: spec.connectorType,
          name: spec.name,
          urlOrQuery: spec.urlOrQuery,
          siteUrl: spec.siteUrl,
          topicId: topic.id,
          status: spec.status,
          trustScore: spec.trustScore,
          discoveryReason: spec.discoveryReason,
        })
        if (added) created.push(added)
      }
    }

    // 2. Match curated catalog sources against compiled expanded topic text with specificity guard
    const catalogCandidates: Array<{
      entry: (typeof CLEAN_SOURCE_CATALOG)[number]
      bestTopic: Topic
      score: number
      narrowResearch: boolean
    }> = []

    for (const entry of CLEAN_SOURCE_CATALOG) {
      let bestTopic: Topic | null = null
      let bestScore = 0
      let bestNarrowResearch = false

      for (const topic of activeTopics) {
        const compiled = compiledByTopic.get(topic.id)!
        const isNarrowResearch =
          compiled.intent === 'research' && compiled.hasNarrowFocus
        const facetBag = compiled.facets
          .flatMap((f) => [f.raw, ...f.expandedTerms])
          .join(' ')
        const fullBag = `${topic.name} ${topic.description} ${topic.keywords.join(
          ' '
        )} ${compiled.expandedTopicText}`

        let facetOverlap = 0
        let broadOverlap = 0
        for (const tag of entry.tags) {
          const isGeneric = GENERIC_BROAD_TAGS.has(tag.toLowerCase())
          if (facetBag && !isGeneric && matchesWholePhrase(facetBag, tag)) {
            facetOverlap += 1
          }
          if (!isGeneric && matchesWholePhrase(fullBag, tag)) {
            broadOverlap += 1
          }
        }

        if (broadOverlap === 0 && facetOverlap === 0) continue

        // Specificity guard: never drown narrow research topics in broad general-interest firehoses
        // unless the source explicitly matches one of the user's focus facets
        if (isNarrowResearch) {
          if (entry.broad && facetOverlap === 0) continue
          if (!entry.research && facetOverlap === 0) continue
        }

        const score =
          facetOverlap * CATALOG_PROVISIONING.facetOverlapWeight +
          broadOverlap +
          (compiled.intent === 'research' && entry.research ? 1 : 0)

        if (score > bestScore) {
          bestScore = score
          bestTopic = topic
          bestNarrowResearch = isNarrowResearch
        }
      }

      if (bestTopic && bestScore > 0) {
        catalogCandidates.push({
          entry,
          bestTopic,
          score: bestScore,
          narrowResearch: bestNarrowResearch,
        })
      }
    }

    // Prioritize highest-relevance catalog matches and cap extra catalog feeds on narrow research topics
    catalogCandidates.sort((a, b) => b.score - a.score)
    const narrowCatalogCounts = new Map<string, number>()

    for (const candidate of catalogCandidates) {
      if (candidate.narrowResearch) {
        const count = narrowCatalogCounts.get(candidate.bestTopic.id) ?? 0
        if (count >= CATALOG_PROVISIONING.narrowResearchCap) continue
        narrowCatalogCounts.set(candidate.bestTopic.id, count + 1)
      }

      const status: SourceStatus = candidate.entry.recommendedStatus ?? 'trial'
      const trust =
        status === 'active' ? SOURCE_TRUST.active : SOURCE_TRUST.trial
      const added = insertSourceIfNew({
        connectorType: candidate.entry.connectorType,
        name: candidate.entry.name,
        urlOrQuery: candidate.entry.urlOrQuery,
        siteUrl: candidate.entry.siteUrl,
        topicId: candidate.bestTopic.id,
        status,
        trustScore: trust,
      })
      if (added) created.push(added)
    }

    // 3. Fallback HN Algolia search query for topics with fewer than minLinkedBeforeFallback sources
    for (const topic of activeTopics) {
      const linkedCount = (
        this.db
          .prepare('SELECT COUNT(*) as c FROM sources WHERE topic_id = ?')
          .get(topic.id) as { c: number }
      ).c

      if (linkedCount < CATALOG_PROVISIONING.minLinkedBeforeFallback) {
        const hasTopicHn = this.db
          .prepare(
            "SELECT id FROM sources WHERE topic_id = ? AND connector_type = 'hackernews' LIMIT 1"
          )
          .get(topic.id)
        if (hasTopicHn) continue

        const compiled = compiledByTopic.get(topic.id)!
        const topTerms =
          compiled.facets.length > 0
            ? compiled.facets
                .slice(0, CATALOG_PROVISIONING.fallbackMaxTerms)
                .map((f) => f.canonical)
                .join(' OR ')
            : topic.keywords.length > 0
            ? topic.keywords
                .slice(0, CATALOG_PROVISIONING.fallbackMaxTerms)
                .join(' OR ')
            : topic.name
        const query = `search:${topTerms}`
        const added = insertSourceIfNew({
          connectorType: 'hackernews',
          name: `HN Search: ${topic.name}`,
          urlOrQuery: query,
          siteUrl: 'https://hn.algolia.com',
          topicId: topic.id,
          status: 'trial',
          trustScore: SOURCE_TRUST.trial,
        })
        if (added) created.push(added)
      }
    }

    return created
  }

  public getProfile(): UserProfile {
    const row = this.db
      .prepare('SELECT * FROM profile WHERE id = 1')
      .get() as Record<string, unknown>

    const parsedPrefs = JSON.parse(String(row.ui_prefs_json ?? '{}')) as {
      density?: 'comfortable' | 'compact'
      theme?: 'light' | 'dark'
      diversityMode?: 'off' | 'balanced' | 'high'
      explorationMode?: 'off' | 'low' | 'balanced' | 'high'
    }
    const parsedEmb = JSON.parse(
      String(row.embedding_config_json ?? '{}')
    ) as Partial<EmbeddingConfig>

    return {
      onboardingCompleted: Boolean(row.onboarding_completed),
      antiInterestsText: String(row.anti_interests_text ?? ''),
      mutedTerms: JSON.parse(String(row.muted_terms_json ?? '[]')),
      briefingSchedule: JSON.parse(String(row.briefing_schedule_json ?? '{}')),
      llmConfig: JSON.parse(String(row.llm_config_json ?? '{}')),
      embeddingConfig: {
        provider: parsedEmb.provider ?? 'local',
        model: parsedEmb.model ?? DEFAULT_LOCAL_EMBEDDING_MODEL,
        apiKey: parsedEmb.apiKey ?? '',
        baseUrl: parsedEmb.baseUrl ?? '',
        textStrategy: parsedEmb.textStrategy === 'rich' ? 'rich' : 'concise',
        savedModels: Array.isArray(parsedEmb.savedModels)
          ? parsedEmb.savedModels.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
          : [],
        crossEncoderModel:
          parsedEmb.crossEncoderModel || DEFAULT_CROSS_ENCODER_MODEL,
        savedCrossEncoderModels: Array.isArray(parsedEmb.savedCrossEncoderModels)
          ? parsedEmb.savedCrossEncoderModels.filter(
              (m): m is string => typeof m === 'string' && m.trim().length > 0
            )
          : [],
      },
      uiPrefs: {
        density: parsedPrefs.density ?? 'comfortable',
        theme: parsedPrefs.theme ?? 'dark',
        diversityMode: parsedPrefs.diversityMode ?? 'balanced',
        explorationMode: parsedPrefs.explorationMode ?? 'low',
      },
      lastSyncAt: row.last_sync_at ? String(row.last_sync_at) : null,
      syncInProgress: this.syncInProgress,
    }
  }

  /**
   * Records viewport impressions for unread, unvoted, unsaved clusters with a per-cluster
   * cooldown so scrolling back and forth within a single session never double-counts.
   */
  public recordImpressions(
    clusterIds: string[],
    cooldownMinutes = DEFAULT_IMPRESSION_COOLDOWN_MINUTES
  ): { incremented: number; fatigued: number } {
    const unique = Array.from(
      new Set(clusterIds.map((id) => id.trim()).filter(Boolean))
    ).slice(0, IMPRESSION_BATCH_MAX)
    if (unique.length === 0) return { incremented: 0, fatigued: 0 }

    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    const cutoffIso = new Date(
      nowMs - Math.max(0, cooldownMinutes) * MS_PER_MINUTE
    ).toISOString()

    let incremented = 0
    let fatigued = 0

    const selectStmt = this.db.prepare(
      `SELECT id, impressions_count, last_impressed_at, read_at, saved_at, feedback
       FROM clusters WHERE id = ?`
    )
    const updateStmt = this.db.prepare(
      `UPDATE clusters
       SET impressions_count = ?, last_impressed_at = ?
       WHERE id = ?`
    )

    this.transaction(() => {
      for (const id of unique) {
        const row = selectStmt.get(id) as
          | {
              id: string
              impressions_count: number
              last_impressed_at: string | null
              read_at: string | null
              saved_at: string | null
              feedback: number
            }
          | undefined
        if (!row) continue
        // Never fatigue read, bookmarked, or explicitly voted stories
        if (row.read_at || row.saved_at || Number(row.feedback ?? 0) !== 0) {
          continue
        }
        if (row.last_impressed_at && row.last_impressed_at > cutoffIso) {
          continue
        }
        const nextCount = Number(row.impressions_count ?? 0) + 1
        updateStmt.run(nextCount, nowIso, id)
        incremented += 1
        if (nextCount >= IMPRESSION_FATIGUE_MIN_VIEWS) fatigued += 1
      }
    })

    return { incremented, fatigued }
  }

  /**
   * Returns explicit interaction counts (upvotes + saves + downvotes) per sourceId
   * for UCB1 exploration-exploitation uncertainty calculations.
   */
  public getSourceInteractionCounts(): Map<string, number> {
    const rows = this.db
      .prepare('SELECT id, stats_json FROM sources')
      .all() as Array<{ id: string; stats_json: string | null }>

    const counts = new Map<string, number>()
    for (const r of rows) {
      try {
        const stats = JSON.parse(r.stats_json ?? '{}') as Partial<SourceStats>
        const n =
          Number(stats.upvotes ?? 0) +
          Number(stats.saves ?? 0) +
          Number(stats.downvotes ?? 0)
        counts.set(r.id, Math.max(0, n))
      } catch {
        counts.set(r.id, 0)
      }
    }
    return counts
  }

  /**
   * Returns explicit positive feedback entries (upvoted or saved) with topic ID
   * and interaction timestamp for recency-weighted multi-interest taste clustering.
   */
  public getPositiveFeedbackEntries(
    limit = POSITIVE_TASTE_HISTORY_LIMIT
  ): Array<{
    id: string
    primaryTopicId: string | null
    interactionAt: string | null
  }> {
    const rows = this.db
      .prepare(
        `SELECT
           id,
           primary_topic_id,
           COALESCE(feedback_at, saved_at, read_at, published_at) AS interaction_at
         FROM clusters
         WHERE feedback = 1 OR saved_at IS NOT NULL
         ORDER BY interaction_at DESC
         LIMIT ?`
      )
      .all(limit) as Array<{
      id: string
      primary_topic_id: string | null
      interaction_at: string | null
    }>
    return rows.map((r) => ({
      id: r.id,
      primaryTopicId: r.primary_topic_id ?? null,
      interactionAt: r.interaction_at ?? null,
    }))
  }

  public updateProfile(patch: Partial<Omit<UserProfile, 'syncInProgress'>>): UserProfile {
    const current = this.getProfile()
    const next = {
      onboardingCompleted:
        patch.onboardingCompleted ?? current.onboardingCompleted,
      antiInterestsText: patch.antiInterestsText ?? current.antiInterestsText,
      mutedTerms: patch.mutedTerms ?? current.mutedTerms,
      briefingSchedule: {
        ...current.briefingSchedule,
        ...patch.briefingSchedule,
      },
      llmConfig: {
        ...current.llmConfig,
        ...patch.llmConfig,
      },
      embeddingConfig: {
        ...current.embeddingConfig,
        ...patch.embeddingConfig,
      },
      uiPrefs: {
        ...current.uiPrefs,
        ...patch.uiPrefs,
      },
      lastSyncAt:
        patch.lastSyncAt !== undefined ? patch.lastSyncAt : current.lastSyncAt,
    }

    this.db
      .prepare(
        `UPDATE profile SET
          onboarding_completed = ?,
          anti_interests_text = ?,
          muted_terms_json = ?,
          briefing_schedule_json = ?,
          llm_config_json = ?,
          embedding_config_json = ?,
          ui_prefs_json = ?,
          last_sync_at = ?
        WHERE id = 1`
      )
      .run(
        next.onboardingCompleted ? 1 : 0,
        next.antiInterestsText,
        JSON.stringify(next.mutedTerms),
        JSON.stringify(next.briefingSchedule),
        JSON.stringify(next.llmConfig),
        JSON.stringify(next.embeddingConfig),
        JSON.stringify(next.uiPrefs),
        next.lastSyncAt
      )

    return this.getProfile()
  }

  public listTopics(): Topic[] {
    const rows = this.db
      .prepare('SELECT * FROM topics ORDER BY weight DESC, created_at ASC')
      .all() as Record<string, unknown>[]

    return rows.map((r) => {
      const rawLens = String(r.lens ?? 'auto')
      const lens: ReaderLens =
        rawLens === 'researcher' ||
        rawLens === 'engineer' ||
        rawLens === 'balanced'
          ? rawLens
          : 'auto'
        let parsedContentMix: TopicContentMix | undefined
        if (r.content_mix_json) {
          try {
            const parsed = JSON.parse(String(r.content_mix_json))
            if (parsed && typeof parsed === 'object') {
              parsedContentMix = parsed as TopicContentMix
            }
          } catch {
            // ignore malformed JSON
          }
        }
        return {
          id: String(r.id),
          name: String(r.name),
          description: String(r.description),
          keywords: JSON.parse(String(r.keywords_json ?? '[]')),
          weight: Number(r.weight),
          adaptiveThreshold: Number(
            r.adaptive_threshold ?? ADAPTIVE_GATE_Z.default
          ),
          color: r.color ? String(r.color) : null,
          lens,
          contentMix: parsedContentMix,
          enabled: Boolean(r.enabled),
          createdAt: String(r.created_at),
        }
      })
  }

  public upsertTopic(input: {
    id?: string
    name: string
    description: string
    keywords?: string[]
    weight?: number
    color?: string | null
    lens?: ReaderLens
    contentMix?: TopicContentMix | null
    enabled?: boolean
  }): Topic {
    const cleanName = input.name.trim()
    const cleanDesc = input.description.trim() || cleanName

    let matchedById = false
    let existing = input.id
      ? (this.db
          .prepare('SELECT * FROM topics WHERE id = ?')
          .get(input.id) as Record<string, unknown> | undefined)
      : undefined
    if (existing) matchedById = true

    if (!existing) {
      existing = this.db
        .prepare(
          `SELECT * FROM topics
           WHERE LOWER(TRIM(name)) = LOWER(?)
           ORDER BY enabled DESC, created_at ASC
           LIMIT 1`
        )
        .get(cleanName) as Record<string, unknown> | undefined
    }

    const id = existing ? String(existing.id) : (input.id ?? crypto.randomUUID())
    const finalName = existing && !matchedById ? String(existing.name) : cleanName

    const existingKeywords: string[] = existing
      ? JSON.parse(String(existing.keywords_json ?? '[]'))
      : []
    const keywordSeed = cleanDesc ? `${finalName}, ${cleanDesc}` : finalName
    const keywords =
      input.keywords !== undefined
        ? input.keywords.length > 0
          ? input.keywords
          : extractKeywordsFromText(keywordSeed)
        : existing && existingKeywords.length > 0
          ? existingKeywords
          : extractKeywordsFromText(keywordSeed)

    const nextColor =
      input.color !== undefined
        ? input.color
        : existing?.color
        ? String(existing.color)
        : null

    const rawPrevLens = String(existing?.lens ?? 'auto')
    const prevLens: ReaderLens =
      rawPrevLens === 'researcher' ||
      rawPrevLens === 'engineer' ||
      rawPrevLens === 'balanced'
        ? rawPrevLens
        : 'auto'
    const nextLens: ReaderLens = input.lens ?? prevLens

    const nextContentMixJson =
      input.contentMix !== undefined
        ? input.contentMix
          ? JSON.stringify(input.contentMix)
          : null
        : existing?.content_mix_json
        ? String(existing.content_mix_json)
        : null

    const nextEnabled = existing
      ? (input.enabled ?? Boolean(existing.enabled))
      : (input.enabled ?? true)

    return this.transaction(() => {
      if (existing) {
        this.db
          .prepare(
            `UPDATE topics SET
              name = ?, description = ?, keywords_json = ?, weight = ?, color = ?, lens = ?, content_mix_json = ?, enabled = ?
             WHERE id = ?`
          )
          .run(
            finalName,
            cleanDesc,
            JSON.stringify(keywords),
            input.weight ?? Number(existing.weight),
            nextColor,
            nextLens,
            nextContentMixJson,
            nextEnabled ? 1 : 0,
            id
          )
      } else {
        this.db
          .prepare(
            `INSERT INTO topics (id, name, description, keywords_json, weight, color, lens, content_mix_json, enabled, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            cleanName,
            cleanDesc,
            JSON.stringify(keywords),
            input.weight ?? TOPIC_WEIGHT.default,
            nextColor,
            nextLens,
            nextContentMixJson,
            nextEnabled ? 1 : 0,
            new Date().toISOString()
          )
      }

      const updated = this.listTopics().find((t) => t.id === id)!
      const focusChanged =
        !existing ||
        String(existing.name) !== updated.name ||
        String(existing.description) !== updated.description ||
        String(existing.keywords_json) !== JSON.stringify(updated.keywords)
      if (updated.enabled) {
        this.provisionCatalogForTopics([updated])
        if (focusChanged) {
          this.reconcileCompiledResearchSources()
        }
      } else {
        // Immediately hide stories tagged solely under a paused topic (unless saved/upvoted)
        this.db
          .prepare(
            `UPDATE clusters
             SET is_gated = 1
             WHERE primary_topic_id = ? AND feedback != 1 AND saved_at IS NULL`
          )
          .run(id)
      }
      return updated
    })
  }

  public updateTopicColor(id: string, color: string | null): Topic | null {
    this.db
      .prepare('UPDATE topics SET color = ? WHERE id = ?')
      .run(color, id)
    return this.listTopics().find((t) => t.id === id) ?? null
  }

  private cleanupOrphanedClustersInTx(): void {
    const orphanRows = this.db
      .prepare(
        `SELECT c.id FROM clusters c
         WHERE NOT EXISTS (SELECT 1 FROM items i WHERE i.cluster_id = c.id)`
      )
      .all() as Array<{ id: string }>

    if (orphanRows.length === 0) return

    const delFts = this.db.prepare('DELETE FROM clusters_fts WHERE cluster_id = ?')
    const delEmb = this.db.prepare(
      "DELETE FROM embeddings WHERE entity_type = 'cluster' AND entity_id = ?"
    )
    const delCe = this.db.prepare(
      'DELETE FROM cross_encoder_scores WHERE cluster_id = ?'
    )
    const delCluster = this.db.prepare('DELETE FROM clusters WHERE id = ?')
    for (const r of orphanRows) {
      delFts.run(r.id)
      delEmb.run(r.id)
      delCe.run(r.id)
      delCluster.run(r.id)
    }
  }

  private deleteTopicInTx(id: string): void {
    // Gate any unvoted/unsaved clusters currently tagged under this topic right away
    this.db
      .prepare(
        `UPDATE clusters
         SET primary_topic_id = NULL, is_gated = 1
         WHERE primary_topic_id = ? AND feedback != 1 AND saved_at IS NULL`
      )
      .run(id)

    // Remove auto-provisioned unpinned sources owned by this topic that have no user engagement
    const ownedSources = this.db
      .prepare("SELECT id, status, stats_json FROM sources WHERE topic_id = ? AND status != 'pinned'")
      .all(id) as Array<{ id: string; status: string; stats_json: string | null }>

    const delSourceStmt = this.db.prepare('DELETE FROM sources WHERE id = ?')
    for (const s of ownedSources) {
      try {
        const stats = JSON.parse(s.stats_json ?? '{}') as Partial<SourceStats>
        if (Number(stats.upvotes ?? 0) === 0 && Number(stats.saves ?? 0) === 0) {
          delSourceStmt.run(s.id)
        }
      } catch {
        delSourceStmt.run(s.id)
      }
    }

    this.db.prepare('DELETE FROM topics WHERE id = ?').run(id)
    this.db
      .prepare(
        "DELETE FROM embeddings WHERE entity_type = 'topic' AND (entity_id = ? OR entity_id LIKE ?)"
      )
      .run(id, `${id}::facet::%`)
    this.db
      .prepare('DELETE FROM cross_encoder_scores WHERE topic_id = ?')
      .run(id)

    this.cleanupOrphanedClustersInTx()
  }

  public deleteTopic(id: string): void {
    this.transaction(() => {
      this.deleteTopicInTx(id)
    })
  }

  /**
   * Atomically reconciles topics, starter sources, and profile on onboarding completion.
   * Deduplicates topics by normalized name and on initial onboarding strips any pre-seeded
   * starter topics & unengaged sources that the user did not opt into.
   */
  public reconcileOnboardingTopicsAndSources(payload: {
    antiInterestsText?: string
    mutedTerms?: string[]
    topics?: Array<{
      id?: string
      name: string
      description: string
      keywords?: string[]
      weight?: number
      lens?: ReaderLens
      contentMix?: TopicContentMix
      enabled?: boolean
    }>
  }): { topics: Topic[]; sources: Source[]; profile: UserProfile } {
    const wasCompleted = this.getProfile().onboardingCompleted

    this.transaction(() => {
      if (payload.topics) {
        // Deduplicate submitted topics by normalized name (enabled entry wins)
        const dedupedByKey = new Map<
          string,
          NonNullable<typeof payload.topics>[number]
        >()
        for (const t of payload.topics) {
          const cleanName = t.name.trim()
          if (!cleanName) continue
          const key = cleanName.toLowerCase()
          const prev = dedupedByKey.get(key)
          if (!prev || (!prev.enabled && t.enabled !== false)) {
            dedupedByKey.set(key, {
              ...t,
              name: cleanName,
              description: t.description.trim() || cleanName,
            })
          }
        }
        const deduped = Array.from(dedupedByKey.values())

        if (!wasCompleted) {
          // On initial onboarding, remove pre-seeded starter topics the user did NOT opt into
          const optedInIds = new Set(
            deduped
              .filter((t) => t.enabled !== false && t.id)
              .map((t) => t.id!)
          )
          const optedInNames = new Set(
            deduped
              .filter((t) => t.enabled !== false)
              .map((t) => t.name.toLowerCase())
          )
          const existingTopics = this.listTopics()
          for (const existing of existingTopics) {
            const kept =
              optedInIds.has(existing.id) ||
              optedInNames.has(existing.name.trim().toLowerCase())
            if (!kept) {
              this.deleteTopicInTx(existing.id)
            }
          }

          // Clear any pre-seeded unengaged non-pinned sources so ONLY opted-in topics' sources exist
          const preSeeded = this.db
            .prepare("SELECT id, stats_json FROM sources WHERE status != 'pinned'")
            .all() as Array<{ id: string; stats_json: string | null }>
          const delSourceStmt = this.db.prepare('DELETE FROM sources WHERE id = ?')
          for (const s of preSeeded) {
            try {
              const stats = JSON.parse(s.stats_json ?? '{}') as Partial<SourceStats>
              if (Number(stats.upvotes ?? 0) === 0 && Number(stats.saves ?? 0) === 0) {
                delSourceStmt.run(s.id)
              }
            } catch {
              delSourceStmt.run(s.id)
            }
          }
          this.cleanupOrphanedClustersInTx()

          for (const t of deduped) {
            if (t.enabled === false) continue
            this.upsertTopic({ ...t, enabled: true })
          }
        } else {
          for (const t of deduped) {
            this.upsertTopic(t)
          }
        }
      }

      this.updateProfile({
        onboardingCompleted: true,
        antiInterestsText: payload.antiInterestsText,
        mutedTerms: payload.mutedTerms,
      })
    })

    return {
      topics: this.listTopics(),
      sources: this.listSources(),
      profile: this.getProfile(),
    }
  }

  public listSources(): Source[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM sources
         ORDER BY
           CASE status
             WHEN 'pinned' THEN 1
             WHEN 'active' THEN 2
             WHEN 'trial' THEN 3
             WHEN 'decayed' THEN 4
             WHEN 'muted' THEN 5
             ELSE 6
           END,
           trust_score DESC,
           name ASC`
      )
      .all() as Record<string, unknown>[]

    return rows.map((r) => this.mapSourceRow(r))
  }

  public getSourceById(id: string): Source | null {
    const row = this.db
      .prepare('SELECT * FROM sources WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined
    return row ? this.mapSourceRow(row) : null
  }

  public getFetchableSources(): Source[] {
    const disabledTopicIds = new Set(
      this.listTopics()
        .filter((t) => !t.enabled)
        .map((t) => t.id)
    )
    return this.listSources().filter(
      (s) =>
        (s.status === 'pinned' || s.status === 'active' || s.status === 'trial') &&
        !(s.status !== 'pinned' && s.topicId && disabledTopicIds.has(s.topicId))
    )
  }

  public upsertSource(input: {
    id?: string
    connectorType: ConnectorType
    name: string
    urlOrQuery: string
    siteUrl: string
    topicId?: string | null
    status?: SourceStatus
    trustScore?: number
    discoveryReason?: string | null
    scoutMeta?: SourceScoutMeta | null
    staged?: boolean
  }): Source {
    const existing = this.db
      .prepare(
        'SELECT * FROM sources WHERE connector_type = ? AND url_or_query = ?'
      )
      .get(input.connectorType, input.urlOrQuery) as
      | Record<string, unknown>
      | undefined

    const scoutMetaJson =
      input.scoutMeta !== undefined
        ? input.scoutMeta
          ? JSON.stringify(input.scoutMeta)
          : null
        : undefined

    const verifiedTopicId = (candidateId: string | null | undefined): string | null => {
      if (!candidateId) return null
      const exists = this.db
        .prepare('SELECT 1 FROM topics WHERE id = ?')
        .get(candidateId)
      return exists ? candidateId : null
    }

    if (existing) {
      const id = String(existing.id)
      const nextStaged =
        input.staged !== undefined
          ? input.staged
            ? 1
            : 0
          : Number(existing.staged ?? 0)
      const nextTopicId =
        input.topicId !== undefined
          ? verifiedTopicId(input.topicId)
          : existing.topic_id
          ? verifiedTopicId(String(existing.topic_id))
          : null
      const nextScoutMetaJson =
        scoutMetaJson !== undefined
          ? scoutMetaJson
          : existing.scout_meta_json
          ? String(existing.scout_meta_json)
          : null
      this.db
        .prepare(
          `UPDATE sources SET
            name = ?, site_url = ?, topic_id = ?,
            status = COALESCE(?, status), trust_score = COALESCE(?, trust_score),
            discovery_reason = COALESCE(?, discovery_reason),
            scout_meta_json = ?,
            staged = ?
           WHERE id = ?`
        )
        .run(
          input.name,
          input.siteUrl,
          nextTopicId,
          input.status ?? null,
          input.trustScore ?? null,
          input.discoveryReason ?? null,
          nextScoutMetaJson,
          nextStaged,
          id
        )
      return this.getSourceById(id)!
    }

    const id = input.id ?? crypto.randomUUID()
    const status = input.status ?? 'pinned'
    const trustScore =
      input.trustScore ??
      (status === 'pinned'
        ? SOURCE_TRUST.pinned
        : status === 'active'
          ? SOURCE_TRUST.active
          : status === 'muted'
            ? SOURCE_TRUST.muted
            : SOURCE_TRUST.trial)
    const initialStats: SourceStats = {
      itemsFetched: 0,
      upvotes: 0,
      downvotes: 0,
      saves: 0,
      opens: 0,
      emptySyncs: 0,
    }

    this.db
      .prepare(
        `INSERT INTO sources (
          id, connector_type, name, url_or_query, site_url, topic_id,
          status, trust_score, discovery_reason, scout_meta_json, staged, stats_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.connectorType,
        input.name,
        input.urlOrQuery,
        input.siteUrl,
        verifiedTopicId(input.topicId),
        status,
        trustScore,
        input.discoveryReason ?? null,
        scoutMetaJson ?? null,
        input.staged ? 1 : 0,
        JSON.stringify(initialStats),
        new Date().toISOString()
      )

    return this.getSourceById(id)!
  }

  public updateSourceStatus(id: string, status: SourceStatus): Source | null {
    const current = this.getSourceById(id)
    if (!current) return null

    let nextTrust = current.trustScore
    if (status === 'pinned' && nextTrust < SOURCE_TRUST.pinned) {
      nextTrust = SOURCE_TRUST.pinned
    }
    if (status === 'active' && nextTrust < SOURCE_TRUST.active) {
      nextTrust = SOURCE_TRUST.active
    }
    if (status === 'trial' && nextTrust < SOURCE_TRUST.trial) {
      nextTrust = SOURCE_TRUST.trial
    }
    if (status === 'muted') nextTrust = SOURCE_TRUST.muted

    this.db
      .prepare('UPDATE sources SET status = ?, trust_score = ?, error_streak = 0 WHERE id = ?')
      .run(status, nextTrust, id)

    return this.getSourceById(id)
  }

  public deleteSource(id: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM sources WHERE id = ?').run(id)
      this.cleanupOrphanedClustersInTx()
    })
  }

  public recordSourceSyncResult(
    id: string,
    result: {
      ok: boolean
      newItemsCount: number
      etag?: string | null
      lastModified?: string | null
      latencyMs?: number
      error?: string
    }
  ): void {
    const source = this.getSourceById(id)
    if (!source) return

    const stats: SourceStats = { ...source.stats }
    stats.lastLatencyMs = result.latencyMs

    let errorStreak = source.errorStreak
    let status = source.status
    let trust = source.trustScore

    if (result.ok) {
      errorStreak = 0
      stats.lastError = undefined
      stats.itemsFetched += result.newItemsCount
      if (result.newItemsCount === 0) {
        stats.emptySyncs += 1
      } else {
        stats.emptySyncs = 0
      }
      // Gentle auto-decay on trial sources that repeatedly produce zero engagement
      if (
        status === 'trial' &&
        stats.itemsFetched >= SOURCE_LIFECYCLE.zeroEngagementMinItems &&
        stats.upvotes === 0 &&
        stats.saves === 0 &&
        stats.opens === 0
      ) {
        trust = Math.max(
          SOURCE_LIFECYCLE.zeroEngagementTrustFloor,
          trust - SOURCE_LIFECYCLE.zeroEngagementDecayStep
        )
        if (trust < SOURCE_TRUST.decayCutoff) {
          status = 'decayed'
        }
      }
    } else {
      errorStreak += 1
      stats.lastError = result.error ?? 'Fetch failed'
      if (
        status === 'trial' &&
        errorStreak >= SOURCE_LIFECYCLE.errorStreakDecayLimit
      ) {
        status = 'decayed'
        trust = Math.min(trust, SOURCE_LIFECYCLE.errorDecayTrustCap)
      }
    }

    this.db
      .prepare(
        `UPDATE sources SET
          etag = COALESCE(?, etag),
          last_modified = COALESCE(?, last_modified),
          last_fetched_at = ?,
          error_streak = ?,
          status = ?,
          trust_score = ?,
          stats_json = ?
         WHERE id = ?`
      )
      .run(
        result.etag ?? null,
        result.lastModified ?? null,
        new Date().toISOString(),
        errorStreak,
        status,
        Number(trust.toFixed(SCORE_PRECISION_DECIMALS)),
        JSON.stringify(stats),
        id
      )
  }

  public queryClusters(opts: {
    topicId?: string
    connectorType?: ConnectorType
    sourceId?: string
    savedOnly?: boolean
    unreadOnly?: boolean
    hideDownvoted?: boolean
    includeGated?: boolean
    includeStaged?: boolean
    searchQuery?: string
    minScore?: number
    limit?: number
    offset?: number
    clusterIds?: string[]
  }): StoryCluster[] {
    const where: string[] = ['1 = 1']
    const params: (string | number)[] = []

    if (opts.clusterIds) {
      if (opts.clusterIds.length === 0) return []
      const placeholders = opts.clusterIds.map(() => '?').join(', ')
      where.push(`c.id IN (${placeholders})`)
      params.push(...opts.clusterIds)
    }

    if (!opts.includeStaged && !opts.savedOnly && !opts.clusterIds) {
      where.push('c.staged = 0')
    }

    const rawSearch = opts.searchQuery?.trim() ?? ''
    const ftsQuery = rawSearch.length > 0 ? buildSafeFtsMatchQuery(rawSearch) : ''
    const useSubstringSearch = rawSearch.length > 0 && !ftsQuery

    if (
      !opts.includeGated &&
      !opts.savedOnly &&
      !opts.clusterIds &&
      !ftsQuery
    ) {
      where.push('c.is_gated = 0')
      where.push('(c.primary_topic_id IS NULL OR t.enabled = 1)')
    }

    if (opts.hideDownvoted !== false && !opts.savedOnly) {
      where.push('c.feedback >= 0')
    }

    if (opts.topicId) {
      where.push('c.primary_topic_id = ?')
      params.push(opts.topicId)
    }

    if (opts.savedOnly) {
      where.push('c.saved_at IS NOT NULL')
    }

    if (opts.unreadOnly) {
      where.push('c.read_at IS NULL')
    }

    if (opts.minScore !== undefined) {
      where.push('c.final_score >= ?')
      params.push(opts.minScore)
    }

    if (opts.connectorType) {
      where.push(
        `EXISTS (
          SELECT 1 FROM items i
          JOIN sources s ON s.id = i.source_id
          WHERE i.cluster_id = c.id AND s.connector_type = ?
        )`
      )
      params.push(opts.connectorType)
    }

    if (opts.sourceId) {
      where.push(
        `EXISTS (
          SELECT 1 FROM items i
          WHERE i.cluster_id = c.id AND i.source_id = ?
        )`
      )
      params.push(opts.sourceId)
    }

    // Exclude clusters whose ONLY sources are muted (except explicitly saved bookmarks or ID lookups)
    const includeMutedSources = Boolean(opts.savedOnly || opts.clusterIds)
    if (!includeMutedSources) {
      where.push(
        `EXISTS (
          SELECT 1 FROM items i
          JOIN sources s ON s.id = i.source_id
          WHERE i.cluster_id = c.id AND s.status != 'muted'
        )`
      )
    }

    let joinFts = ''
    let orderClause = 'c.final_score DESC, c.published_at DESC'

    if (ftsQuery) {
      joinFts = 'JOIN clusters_fts fts ON fts.cluster_id = c.id'
      where.push('clusters_fts MATCH ?')
      params.push(ftsQuery)
      orderClause = 'bm25(clusters_fts) ASC, c.final_score DESC'
    } else if (useSubstringSearch) {
      // Fallback for symbol-heavy or ultra-short queries (e.g. "C++", "C#", "R")
      const likeTerm = `%${rawSearch.toLowerCase()}%`
      where.push(
        '(LOWER(c.representative_title) LIKE ? OR LOWER(c.snippet) LIKE ?)'
      )
      params.push(likeTerm, likeTerm)
    }

    const limit = opts.limit ?? DEFAULT_CLUSTER_QUERY_LIMIT
    const offset = opts.offset ?? 0

    const sql = `
      SELECT c.*, t.name AS primary_topic_name
      FROM clusters c
      LEFT JOIN topics t ON t.id = c.primary_topic_id
      ${joinFts}
      WHERE ${where.join(' AND ')}
      ORDER BY ${orderClause}
      LIMIT ? OFFSET ?
    `

    const rows = this.db
      .prepare(sql)
      .all(...params, limit, offset) as Record<string, unknown>[]

    if (rows.length === 0) return []

    const clusterIds = rows.map((r) => String(r.id))
    const clusterMetaById = new Map<
      string,
      { title: string; canonicalUrl: string }
    >(
      rows.map((r) => [
        String(r.id),
        {
          title: String(r.representative_title ?? ''),
          canonicalUrl: String(r.canonical_url ?? ''),
        },
      ])
    )
    const { sourcesByCluster, signalBadgesByCluster, contentKindByCluster } =
      this.loadClusterBadges(clusterIds, clusterMetaById, includeMutedSources)
    const activeLensByTopicId = new Map<string, ResolvedReaderLens>()
    for (const topic of this.listTopics()) {
      activeLensByTopicId.set(topic.id, compileTopicIntent(topic).effectiveLens)
    }

    const mapped = rows.map((r) => {
      const cid = String(r.id)
      const topicId = r.primary_topic_id ? String(r.primary_topic_id) : null
      return this.mapClusterRow(
        r,
        sourcesByCluster.get(cid) ?? [],
        signalBadgesByCluster.get(cid) ?? [],
        topicId ? activeLensByTopicId.get(topicId) : undefined,
        contentKindByCluster.get(cid)
      )
    })

    if (opts.clusterIds) {
      const orderMap = new Map(opts.clusterIds.map((id, idx) => [id, idx]))
      mapped.sort((a, b) => (orderMap.get(a.id) ?? 0) - (orderMap.get(b.id) ?? 0))
    }

    return mapped
  }

  public getClusterById(id: string): StoryCluster | null {
    const row = this.db
      .prepare(
        `SELECT c.*, t.name AS primary_topic_name
         FROM clusters c
         LEFT JOIN topics t ON t.id = c.primary_topic_id
         WHERE c.id = ?`
      )
      .get(id) as Record<string, unknown> | undefined

    if (!row) return null
    const clusterMetaById = new Map([
      [
        id,
        {
          title: String(row.representative_title ?? ''),
          canonicalUrl: String(row.canonical_url ?? ''),
        },
      ],
    ])
    const { sourcesByCluster, signalBadgesByCluster, contentKindByCluster } =
      this.loadClusterBadges([id], clusterMetaById, Boolean(row.saved_at))
    const topicId = row.primary_topic_id ? String(row.primary_topic_id) : null
    const topic = topicId
      ? this.listTopics().find((t) => t.id === topicId)
      : undefined
    const activeLens = topic ? compileTopicIntent(topic).effectiveLens : undefined
    return this.mapClusterRow(
      row,
      sourcesByCluster.get(id) ?? [],
      signalBadgesByCluster.get(id) ?? [],
      activeLens,
      contentKindByCluster.get(id)
    )
  }

  private loadClusterBadges(
    clusterIds: string[],
    clusterMetaById: Map<string, { title: string; canonicalUrl: string }>,
    includeMuted = false
  ): {
    sourcesByCluster: Map<string, ClusterSourceBadge[]>
    signalBadgesByCluster: Map<string, SignalBadge[]>
    contentKindByCluster: Map<string, ContentKind>
  } {
    const sourcesByCluster = new Map<string, ClusterSourceBadge[]>()
    const signalBadgesByCluster = new Map<string, SignalBadge[]>()
    const contentKindByCluster = new Map<string, ContentKind>()
    if (clusterIds.length === 0) {
      return { sourcesByCluster, signalBadgesByCluster, contentKindByCluster }
    }

    const placeholders = clusterIds.map(() => '?').join(', ')
    const mutedClause = includeMuted ? '' : " AND s.status != 'muted'"
    const rows = this.db
      .prepare(
        `SELECT
          i.id AS item_id,
          i.cluster_id,
          i.source_id,
          i.url,
          i.comments_url,
          i.score_points,
          i.comment_count,
          i.raw_meta_json,
          s.name AS source_name,
          s.connector_type,
          s.status AS source_status
         FROM items i
         JOIN sources s ON s.id = i.source_id
         WHERE i.cluster_id IN (${placeholders})${mutedClause}
         ORDER BY i.score_points DESC, i.published_at ASC`
      )
      .all(...clusterIds) as Record<string, unknown>[]

    const signalRowsByCluster = new Map<string, RawItemSignalRow[]>()
    const distinctSourcesByCluster = new Map<string, Set<string>>()

    for (const r of rows) {
      const cid = String(r.cluster_id)
      const list = sourcesByCluster.get(cid) ?? []
      list.push({
        itemId: String(r.item_id),
        sourceId: String(r.source_id),
        sourceName: String(r.source_name),
        connectorType: String(r.connector_type) as ConnectorType,
        sourceStatus: String(r.source_status) as SourceStatus,
        url: String(r.url),
        commentsUrl: r.comments_url ? String(r.comments_url) : null,
        scorePoints: Number(r.score_points ?? 0),
        commentCount: Number(r.comment_count ?? 0),
      })
      sourcesByCluster.set(cid, list)

      const srcSet = distinctSourcesByCluster.get(cid) ?? new Set<string>()
      srcSet.add(String(r.source_id))
      distinctSourcesByCluster.set(cid, srcSet)

      const sigList = signalRowsByCluster.get(cid) ?? []
      sigList.push({
        connectorType: String(r.connector_type),
        sourceName: String(r.source_name),
        scorePoints: Number(r.score_points ?? 0),
        commentCount: Number(r.comment_count ?? 0),
        rawMetaJson: r.raw_meta_json ? String(r.raw_meta_json) : null,
      })
      signalRowsByCluster.set(cid, sigList)
    }

    for (const cid of clusterIds) {
      const sigRows = signalRowsByCluster.get(cid) ?? []
      const distinctCount = distinctSourcesByCluster.get(cid)?.size ?? 1
      const extracted = extractClusterSignals(sigRows, distinctCount)
      signalBadgesByCluster.set(
        cid,
        buildClusterSignalBadges(extracted, distinctCount)
      )
      const meta = clusterMetaById.get(cid)
      if (meta) {
        contentKindByCluster.set(
          cid,
          classifyClusterContentKind(
            meta.title,
            meta.canonicalUrl,
            sigRows,
            extracted
          )
        )
      }
    }

    return { sourcesByCluster, signalBadgesByCluster, contentKindByCluster }
  }

  public recordClusterInteraction(
    clusterId: string,
    action: {
      markRead?: boolean
      toggleSaved?: boolean
      saved?: boolean
      feedback?: FeedbackValue
    }
  ): StoryCluster | null {
    const current = this.getClusterById(clusterId)
    if (!current) return null

    const now = new Date().toISOString()
    let readAt = current.readAt
    if (action.markRead && !readAt) {
      readAt = now
    }

    let savedAt = current.savedAt
    if (action.toggleSaved) {
      savedAt = savedAt ? null : now
    } else if (action.saved !== undefined) {
      savedAt = action.saved ? savedAt ?? now : null
    }

    const prevFeedback = current.feedback
    const nextFeedback =
      action.feedback !== undefined ? action.feedback : current.feedback
    const feedbackChanged = nextFeedback !== prevFeedback

    this.transaction(() => {
      if (feedbackChanged) {
        if (prevFeedback === -1 && nextFeedback === 0) {
          // Immediately restore learned tier1_score & visibility when undoing a downvote
          const restoredFinal = Number(
            Math.max(0, current.tier1Score).toFixed(FINAL_SCORE_DECIMALS)
          )
          this.db
            .prepare(
              `UPDATE clusters
               SET read_at = ?, saved_at = ?, feedback = ?, feedback_at = NULL,
                   final_score = ?,
                   is_gated = CASE WHEN primary_topic_id IS NOT NULL THEN 0 ELSE is_gated END
               WHERE id = ?`
            )
            .run(readAt, savedAt, nextFeedback, restoredFinal, clusterId)
        } else if (nextFeedback === -1) {
          this.db
            .prepare(
              `UPDATE clusters
               SET read_at = ?, saved_at = ?, feedback = ?, feedback_at = ?,
                   final_score = 0
               WHERE id = ?`
            )
            .run(readAt, savedAt, nextFeedback, now, clusterId)
        } else {
          this.db
            .prepare(
              `UPDATE clusters
               SET read_at = ?, saved_at = ?, feedback = ?, feedback_at = ?
               WHERE id = ?`
            )
            .run(
              readAt,
              savedAt,
              nextFeedback,
              nextFeedback === 0 ? null : now,
              clusterId
            )
        }
      } else {
        this.db
          .prepare(
            `UPDATE clusters
             SET read_at = ?, saved_at = ?, feedback = ?
             WHERE id = ?`
          )
          .run(readAt, savedAt, nextFeedback, clusterId)
      }

      // Propagate signals to contributing sources (Trial & Auto-Decay loop!)
      const wasSaved = Boolean(current.savedAt)
      const isNowSaved = Boolean(savedAt)
      const saveChanged = isNowSaved !== wasSaved

      const uniqueSourceIds = Array.from(
        new Set(current.sources.map((badge) => badge.sourceId))
      )
      for (const sourceId of uniqueSourceIds) {
        const source = this.getSourceById(sourceId)
        if (!source) continue

        const stats: SourceStats = { ...source.stats }
        let trustDelta = 0

        if (action.markRead && !current.readAt) {
          stats.opens += 1
          trustDelta += TRUST_DELTA.open
        }

        if (saveChanged) {
          if (isNowSaved) {
            stats.saves += 1
            trustDelta += TRUST_DELTA.save
          } else {
            stats.saves = Math.max(0, stats.saves - 1)
            trustDelta -= TRUST_DELTA.save
          }
        }

        if (nextFeedback !== prevFeedback) {
          if (prevFeedback === 1) {
            stats.upvotes = Math.max(0, stats.upvotes - 1)
            trustDelta -= TRUST_DELTA.upvote
          } else if (prevFeedback === -1) {
            stats.downvotes = Math.max(0, stats.downvotes - 1)
            trustDelta += TRUST_DELTA.downvote
          }

          if (nextFeedback === 1) {
            stats.upvotes += 1
            trustDelta += TRUST_DELTA.upvote
          } else if (nextFeedback === -1) {
            stats.downvotes += 1
            trustDelta -= TRUST_DELTA.downvote
          }
        }

        if (trustDelta !== 0 || (action.markRead && !current.readAt) || saveChanged || feedbackChanged) {
          const nextTrust = Math.max(
            SOURCE_LIFECYCLE.minActiveTrust,
            Math.min(SOURCE_LIFECYCLE.maxTrust, source.trustScore + trustDelta)
          )
          let nextStatus = source.status

          // Promote high-performing trial sources to active
          if (
            source.status === 'trial' &&
            nextTrust >= SOURCE_TRUST.active &&
            stats.upvotes + stats.saves >=
              SOURCE_LIFECYCLE.promotionMinPositiveSignals
          ) {
            nextStatus = 'active'
          }
          // Auto-decay disliked trial sources
          if (source.status === 'trial' && nextTrust < SOURCE_TRUST.decayCutoff) {
            nextStatus = 'decayed'
          }
          // Restore auto-decayed source back to trial when a downvote is undone
          if (
            prevFeedback === -1 &&
            nextFeedback === 0 &&
            source.status === 'decayed' &&
            nextTrust >= SOURCE_TRUST.decayCutoff
          ) {
            nextStatus = 'trial'
          }

          this.db
            .prepare(
              `UPDATE sources
               SET trust_score = ?, status = ?, stats_json = ?
               WHERE id = ?`
            )
            .run(
              Number(nextTrust.toFixed(SCORE_PRECISION_DECIMALS)),
              nextStatus,
              JSON.stringify(stats),
              source.id
            )
        }
      }

      // Boost or penalize topic weight AND adapt per-topic z-score relevance gate based on user feedback
      if (current.primaryTopicId) {
        const topicRow = this.db
          .prepare('SELECT adaptive_threshold FROM topics WHERE id = ?')
          .get(current.primaryTopicId) as
          | { adaptive_threshold: number }
          | undefined

        if (topicRow) {
          let nextGate = Number(
            topicRow.adaptive_threshold ?? ADAPTIVE_GATE_Z.default
          )
          let topicWeightDelta = 0

          if (nextFeedback !== prevFeedback) {
            // Undo previous vote effect first so toggling doesn't drift infinitely
            if (prevFeedback === 1) {
              topicWeightDelta -= TOPIC_WEIGHT_DELTA.upvote
              nextGate += ADAPTIVE_GATE_Z.step
            } else if (prevFeedback === -1) {
              topicWeightDelta += TOPIC_WEIGHT_DELTA.downvote
              nextGate -= ADAPTIVE_GATE_Z.step
            }

            if (nextFeedback === 1) {
              topicWeightDelta += TOPIC_WEIGHT_DELTA.upvote
              // User liked a story in this topic -> gently relax z-offset gate
              nextGate -= ADAPTIVE_GATE_Z.step
            } else if (nextFeedback === -1) {
              topicWeightDelta -= TOPIC_WEIGHT_DELTA.downvote
              // User rejected a story -> gently tighten z-offset gate
              nextGate += ADAPTIVE_GATE_Z.step
            }
          } else if (saveChanged) {
            nextGate += isNowSaved
              ? -(ADAPTIVE_GATE_Z.step / 2)
              : ADAPTIVE_GATE_Z.step / 2
          }

          nextGate = Number(
            Math.max(
              ADAPTIVE_GATE_Z.min,
              Math.min(ADAPTIVE_GATE_Z.max, nextGate)
            ).toFixed(SCORE_PRECISION_DECIMALS)
          )

          this.db
            .prepare(
              `UPDATE topics
               SET weight = MAX(?, MIN(?, weight + ?)),
                   adaptive_threshold = ?
               WHERE id = ?`
            )
            .run(
              TOPIC_WEIGHT.min,
              TOPIC_WEIGHT.max,
              topicWeightDelta,
              nextGate,
              current.primaryTopicId
            )
        }
      }
    })

    return this.getClusterById(clusterId)
  }

  public getCachedArticle(clusterId: string): CleanArticleResponse | null {
    const row = this.db
      .prepare('SELECT * FROM articles_cache WHERE cluster_id = ?')
      .get(clusterId) as Record<string, unknown> | undefined
    if (!row) return null

    const wordCount = Number(row.word_count ?? 0)
    return {
      clusterId: String(row.cluster_id),
      url: String(row.url),
      title: String(row.title),
      byline: row.byline ? String(row.byline) : null,
      siteName: row.site_name ? String(row.site_name) : null,
      cleanHtml: String(row.clean_html),
      excerpt: row.excerpt ? String(row.excerpt) : null,
      wordCount,
      readingTimeMinutes: Math.max(1, Math.round(wordCount / READING_WPM)),
      extractedAt: String(row.extracted_at),
      extractionFallback: Boolean(row.extraction_fallback),
      discussions: JSON.parse(String(row.discussions_json ?? '[]')),
    }
  }

  public saveCachedArticle(article: CleanArticleResponse): void {
    this.transaction(() => {
      const exists = this.db
        .prepare('SELECT 1 FROM clusters WHERE id = ?')
        .get(article.clusterId)
      if (!exists) return
      this.db
        .prepare(
          `INSERT INTO articles_cache (
            cluster_id, url, title, byline, site_name, clean_html,
            excerpt, word_count, extraction_fallback, discussions_json, extracted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(cluster_id) DO UPDATE SET
            clean_html = excluded.clean_html,
            byline = excluded.byline,
            site_name = excluded.site_name,
            excerpt = excluded.excerpt,
            word_count = excluded.word_count,
            extraction_fallback = excluded.extraction_fallback,
            discussions_json = excluded.discussions_json,
            extracted_at = excluded.extracted_at`
        )
        .run(
          article.clusterId,
          article.url,
          article.title,
          article.byline,
          article.siteName,
          article.cleanHtml,
          article.excerpt,
          article.wordCount,
          article.extractionFallback ? 1 : 0,
          JSON.stringify(article.discussions),
          article.extractedAt
        )
    })
  }

  public saveBriefing(input: {
    title: string
    usedLlm: boolean
    overviewMarkdown: string
    clusterIds: string[]
  }): BriefingEdition {
    const id = crypto.randomUUID()
    const generatedAt = new Date().toISOString()

    this.db
      .prepare(
        `INSERT INTO briefings (id, title, generated_at, used_llm, overview_markdown, cluster_ids_json)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.title,
        generatedAt,
        input.usedLlm ? 1 : 0,
        input.overviewMarkdown,
        JSON.stringify(input.clusterIds)
      )

    return {
      id,
      title: input.title,
      generatedAt,
      usedLlm: input.usedLlm,
      overviewMarkdown: input.overviewMarkdown,
      clusters: this.queryClusters({
        clusterIds: input.clusterIds,
        hideDownvoted: true,
      }),
    }
  }

  public getLatestBriefing(): BriefingEdition | null {
    const row = this.db
      .prepare('SELECT * FROM briefings ORDER BY generated_at DESC LIMIT 1')
      .get() as Record<string, unknown> | undefined

    if (!row) return null
    const clusterIds: string[] = JSON.parse(String(row.cluster_ids_json ?? '[]'))

    return {
      id: String(row.id),
      title: String(row.title),
      generatedAt: String(row.generated_at),
      usedLlm: Boolean(row.used_llm),
      overviewMarkdown: String(row.overview_markdown ?? ''),
      clusters: this.queryClusters({
        clusterIds,
        hideDownvoted: true,
      }),
    }
  }

  public getEmbeddingsMap(
    entityType: 'topic' | 'cluster' | 'anti_interest' | 'catalog',
    modelId: string
  ): Map<string, { contentHash: string; vector: Float32Array }> {
    const rows = this.db
      .prepare(
        `SELECT entity_id, content_hash, vector_blob
         FROM embeddings
         WHERE entity_type = ? AND model_id = ?`
      )
      .all(entityType, modelId) as Array<{
      entity_id: string
      content_hash: string
      vector_blob: Uint8Array
    }>

    const map = new Map<string, { contentHash: string; vector: Float32Array }>()
    for (const r of rows) {
      map.set(r.entity_id, {
        contentHash: r.content_hash,
        vector: deserializeVector(r.vector_blob),
      })
    }
    return map
  }

  public saveEmbeddingsBatch(
    entries: Array<{
      entityType: 'topic' | 'cluster' | 'anti_interest' | 'catalog'
      entityId: string
      modelId: string
      contentHash: string
      vector: Float32Array
    }>
  ): void {
    if (entries.length === 0) return
    const now = new Date().toISOString()
    this.transaction(() => {
      const stmt = this.db.prepare(
        `INSERT INTO embeddings (
          entity_type, entity_id, model_id, content_hash, vector_blob, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(entity_type, entity_id, model_id) DO UPDATE SET
          content_hash = excluded.content_hash,
          vector_blob = excluded.vector_blob,
          updated_at = excluded.updated_at`
      )
      for (const e of entries) {
        stmt.run(
          e.entityType,
          e.entityId,
          e.modelId,
          e.contentHash,
          serializeVector(e.vector),
          now
        )
      }
    })
  }

  public getEmbeddingsForClusterIds(
    clusterIds: string[],
    modelId: string
  ): Map<string, Float32Array> {
    const map = new Map<string, Float32Array>()
    if (clusterIds.length === 0) return map
    const placeholders = clusterIds.map(() => '?').join(', ')
    const rows = this.db
      .prepare(
        `SELECT entity_id, vector_blob
         FROM embeddings
         WHERE entity_type = 'cluster' AND model_id = ? AND entity_id IN (${placeholders})`
      )
      .all(modelId, ...clusterIds) as Array<{
      entity_id: string
      vector_blob: Uint8Array
    }>
    for (const r of rows) {
      map.set(String(r.entity_id), deserializeVector(r.vector_blob))
    }

    // If a remote embedding provider fell back to local ONNX embeddings, look up missing IDs under the local model
    const localFallbackId = getLocalFallbackEmbeddingModelId()
    if (modelId !== localFallbackId && map.size < clusterIds.length) {
      const missingIds = clusterIds.filter((id) => !map.has(id))
      if (missingIds.length > 0) {
        const fbPlaceholders = missingIds.map(() => '?').join(', ')
        const fbRows = this.db
          .prepare(
            `SELECT entity_id, vector_blob
             FROM embeddings
             WHERE entity_type = 'cluster' AND model_id = ? AND entity_id IN (${fbPlaceholders})`
          )
          .all(localFallbackId, ...missingIds) as Array<{
          entity_id: string
          vector_blob: Uint8Array
        }>
        for (const r of fbRows) {
          map.set(String(r.entity_id), deserializeVector(r.vector_blob))
        }
      }
    }

    return map
  }

  public getCrossEncoderScoresMap(
    modelId: string
  ): Map<string, { contentHash: string; prob: number }> {
    const rows = this.db
      .prepare(
        `SELECT topic_id, cluster_id, content_hash, prob
         FROM cross_encoder_scores
         WHERE model_id = ?`
      )
      .all(modelId) as Array<{
      topic_id: string
      cluster_id: string
      content_hash: string
      prob: number
    }>
    const map = new Map<string, { contentHash: string; prob: number }>()
    for (const r of rows) {
      map.set(`${r.topic_id}|${r.cluster_id}`, {
        contentHash: String(r.content_hash),
        prob: Number(r.prob),
      })
    }
    return map
  }

  public saveCrossEncoderScoresBatch(
    entries: Array<{
      topicId: string
      clusterId: string
      modelId: string
      contentHash: string
      prob: number
    }>
  ): void {
    if (entries.length === 0) return
    const now = new Date().toISOString()
    this.transaction(() => {
      const stmt = this.db.prepare(
        `INSERT INTO cross_encoder_scores (
          topic_id, cluster_id, model_id, content_hash, prob, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(topic_id, cluster_id, model_id) DO UPDATE SET
          content_hash = excluded.content_hash,
          prob = excluded.prob,
          updated_at = excluded.updated_at`
      )
      for (const e of entries) {
        stmt.run(e.topicId, e.clusterId, e.modelId, e.contentHash, e.prob, now)
      }
    })
  }

  public getCrossEncoderCount(modelId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS c FROM cross_encoder_scores WHERE model_id = ?')
      .get(modelId) as { c: number }
    return Number(row?.c ?? 0)
  }

  public getRankingModelRow(): {
    weights: Record<string, number>
    bias: number
    positiveSamples: number
    negativeSamples: number
    updatedAt: string
  } | null {
    const row = this.db
      .prepare('SELECT * FROM ranking_model WHERE id = 1')
      .get() as Record<string, unknown> | undefined
    if (!row) return null
    try {
      return {
        weights: JSON.parse(String(row.weights_json ?? '{}')),
        bias: Number(row.bias ?? 0),
        positiveSamples: Number(row.positive_samples ?? 0),
        negativeSamples: Number(row.negative_samples ?? 0),
        updatedAt: String(row.updated_at),
      }
    } catch {
      return null
    }
  }

  public saveRankingModelRow(input: {
    weights: Record<string, number>
    bias: number
    positiveSamples: number
    negativeSamples: number
  }): void {
    const now = new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO ranking_model (id, weights_json, bias, positive_samples, negative_samples, updated_at)
         VALUES (1, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           weights_json = excluded.weights_json,
           bias = excluded.bias,
           positive_samples = excluded.positive_samples,
           negative_samples = excluded.negative_samples,
           updated_at = excluded.updated_at`
      )
      .run(
        JSON.stringify(input.weights),
        input.bias,
        input.positiveSamples,
        input.negativeSamples,
        now
      )
  }

  public resetRankingModel(): void {
    this.db.prepare('DELETE FROM ranking_model WHERE id = 1').run()
  }

  public getStagedSummary(): StagedSummary {
    const clustersRow = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM clusters c
         WHERE c.staged = 1 AND c.is_gated = 0 AND c.feedback >= 0
           AND EXISTS (
             SELECT 1 FROM items i
             JOIN sources s ON s.id = i.source_id
             WHERE i.cluster_id = c.id AND s.status != 'muted'
           )`
      )
      .get() as { c: number }
    const sourcesRow = this.db
      .prepare("SELECT COUNT(*) AS c FROM sources WHERE staged = 1 AND status != 'muted'")
      .get() as { c: number }

    return {
      stagedClustersCount: Number(clustersRow?.c ?? 0),
      stagedSourcesCount: Number(sourcesRow?.c ?? 0),
    }
  }

  public flushStagedContent(): StagedSummary {
    const before = this.getStagedSummary()
    this.transaction(() => {
      this.db.prepare('UPDATE sources SET staged = 0 WHERE staged = 1').run()
      this.db.prepare('UPDATE clusters SET staged = 0 WHERE staged = 1').run()
    })
    return before
  }

  public getRecentlyProbedDomains(
    ttlDays = DEFAULT_PROBED_DOMAIN_TTL_DAYS
  ): Set<string> {
    const cutoff = new Date(Date.now() - ttlDays * MS_PER_DAY).toISOString()
    const rows = this.db
      .prepare('SELECT host FROM probed_domains WHERE probed_at >= ?')
      .all(cutoff) as Array<{ host: string }>
    return new Set(rows.map((r) => r.host.toLowerCase()))
  }

  public recordProbedDomain(host: string, outcome: string): void {
    this.db
      .prepare(
        `INSERT INTO probed_domains (host, outcome, probed_at)
         VALUES (?, ?, ?)
         ON CONFLICT(host) DO UPDATE SET
           outcome = excluded.outcome,
           probed_at = excluded.probed_at`
      )
      .run(host.toLowerCase(), outcome, new Date().toISOString())
  }

  public getScoutFeedbackContext(topicIds?: string[]): {
    positive: Array<{ title: string; domain: string; topicName: string | null }>
    negative: Array<{ title: string; domain: string }>
  } {
    const extractDomain = (url: string): string => {
      try {
        return new URL(url).hostname.replace(/^www\./, '').toLowerCase()
      } catch {
        return ''
      }
    }

    const posRows = this.db
      .prepare(
        `SELECT c.representative_title, c.canonical_url, c.primary_topic_id, t.name AS topic_name
         FROM clusters c
         LEFT JOIN topics t ON t.id = c.primary_topic_id
         WHERE c.feedback = 1 OR c.saved_at IS NOT NULL
         ORDER BY COALESCE(c.feedback_at, c.saved_at, c.published_at) DESC
         LIMIT ?`
      )
      .all(SCOUT_FEEDBACK_LIMITS.positiveScan) as Array<{
      representative_title: string
      canonical_url: string
      primary_topic_id: string | null
      topic_name: string | null
    }>

    const targetSet =
      topicIds && topicIds.length > 0 ? new Set(topicIds) : null
    const prioritizedPos = targetSet
      ? [
          ...posRows.filter(
            (r) => r.primary_topic_id && targetSet.has(r.primary_topic_id)
          ),
          ...posRows.filter(
            (r) => !r.primary_topic_id || !targetSet.has(r.primary_topic_id)
          ),
        ]
      : posRows

    const positive = prioritizedPos
      .slice(0, SCOUT_FEEDBACK_LIMITS.positiveMax)
      .map((r) => ({
        title: String(r.representative_title).slice(
          0,
          SCOUT_FEEDBACK_LIMITS.titleMaxChars
        ),
        domain: extractDomain(String(r.canonical_url ?? '')),
        topicName: r.topic_name ? String(r.topic_name) : null,
      }))

    const negRows = this.db
      .prepare(
        `SELECT representative_title, canonical_url
         FROM clusters
         WHERE feedback = -1
         ORDER BY COALESCE(feedback_at, published_at) DESC
         LIMIT ?`
      )
      .all(SCOUT_FEEDBACK_LIMITS.negativeMax) as Array<{
      representative_title: string
      canonical_url: string
    }>

    const negative = negRows.map((r) => ({
      title: String(r.representative_title).slice(
        0,
        SCOUT_FEEDBACK_LIMITS.titleMaxChars
      ),
      domain: extractDomain(String(r.canonical_url ?? '')),
    }))

    return { positive, negative }
  }

  private mapSourceRow(r: Record<string, unknown>): Source {
    let scoutMeta: SourceScoutMeta | null = null
    if (r.scout_meta_json) {
      try {
        scoutMeta = JSON.parse(String(r.scout_meta_json)) as SourceScoutMeta
      } catch {
        scoutMeta = null
      }
    }
    return {
      id: String(r.id),
      connectorType: String(r.connector_type) as ConnectorType,
      name: String(r.name),
      urlOrQuery: String(r.url_or_query),
      siteUrl: String(r.site_url),
      topicId: r.topic_id ? String(r.topic_id) : null,
      status: String(r.status) as SourceStatus,
      trustScore: Number(r.trust_score),
      discoveryReason: r.discovery_reason ? String(r.discovery_reason) : null,
      scoutMeta,
      staged: Boolean(r.staged),
      etag: r.etag ? String(r.etag) : null,
      lastModified: r.last_modified ? String(r.last_modified) : null,
      lastFetchedAt: r.last_fetched_at ? String(r.last_fetched_at) : null,
      errorStreak: Number(r.error_streak ?? 0),
      stats: JSON.parse(String(r.stats_json ?? '{}')),
      createdAt: String(r.created_at),
    }
  }

  private mapClusterRow(
    r: Record<string, unknown>,
    sources: ClusterSourceBadge[],
    signalBadges: SignalBadge[] = [],
    activeLens?: ResolvedReaderLens,
    contentKind?: ContentKind
  ): StoryCluster {
    return {
      id: String(r.id),
      canonicalUrl: String(r.canonical_url),
      representativeTitle: String(r.representative_title),
      author: r.author ? String(r.author) : null,
      snippet: String(r.snippet ?? ''),
      summaryTakeaway: r.summary_takeaway ? String(r.summary_takeaway) : null,
      whyItMatters: r.why_it_matters ? String(r.why_it_matters) : null,
      primaryTopicId: r.primary_topic_id ? String(r.primary_topic_id) : null,
      primaryTopicName: r.primary_topic_name
        ? String(r.primary_topic_name)
        : null,
      semanticScore: Number(r.semantic_score ?? 0),
      isGated: Boolean(r.is_gated),
      staged: Boolean(r.staged),
      tier1Score: Number(r.tier1_score ?? 0),
      finalScore: Number(r.final_score ?? 0),
      sourceCount: Number(r.source_count ?? sources.length ?? 1),
      discussionPoints: Number(r.discussion_points ?? 0),
      commentCount: Number(r.comment_count ?? 0),
      firstSeenAt: String(r.first_seen_at),
      publishedAt: String(r.published_at),
      readAt: r.read_at ? String(r.read_at) : null,
      savedAt: r.saved_at ? String(r.saved_at) : null,
      feedback: Number(r.feedback ?? 0) as FeedbackValue,
      sources,
      signalBadges,
      activeLens,
      contentKind,
    }
  }
}

export const STOP_WORDS = new Set([
  'an',
  'as',
  'at',
  'be',
  'by',
  'do',
  'if',
  'in',
  'is',
  'it',
  'my',
  'no',
  'of',
  'on',
  'or',
  'so',
  'to',
  'up',
  'us',
  'we',
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'into',
  'about',
  'your',
  'what',
  'when',
  'where',
  'which',
  'their',
  'there',
  'have',
  'will',
  'more',
  'less',
  'like',
  'deep',
  'dive',
  'practical',
  'notable',
  'major',
  'other',
  'using',
])

const KEYWORD_PHRASE_MAX_WORDS = 3

export function extractKeywordsFromText(text: string): string[] {
  const results: string[] = []
  const segments = text.includes(',') || text.includes(';') || text.includes('\n')
    ? text.split(/[,;\n]+/)
    : [text]

  for (const segment of segments) {
    const cleanedSegment = segment
      .toLowerCase()
      .replace(/[^a-z0-9+#.\-\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!cleanedSegment) continue
    const words = cleanedSegment
      .split(/\s+/)
      .map((t) => t.replace(/^[.-]+|[.-]+$/g, ''))
      .filter(Boolean)

    if (
      segments.length > 1 &&
      words.length >= 1 &&
      words.length <= KEYWORD_PHRASE_MAX_WORDS
    ) {
      const phrase = words.join(' ')
      if (
        phrase.length >= EXTRACT_KEYWORD_MIN_CHARS &&
        !STOP_WORDS.has(phrase) &&
        words.some((w) => !STOP_WORDS.has(w))
      ) {
        results.push(phrase)
        continue
      }
    }

    for (const token of words) {
      if (token.length >= EXTRACT_KEYWORD_MIN_CHARS && !STOP_WORDS.has(token)) {
        results.push(token)
      }
    }
  }

  return Array.from(new Set(results)).slice(0, EXTRACT_KEYWORD_MAX_COUNT)
}

export function buildSafeFtsMatchQuery(raw: string): string {
  const tokens = raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= MIN_LEXICAL_TERM_CHARS)
    .slice(0, FTS_MAX_TOKENS)

  if (tokens.length === 0) return ''
  return tokens.map((t) => `${t}*`).join(' OR ')
}

export function matchesWholePhrase(haystack: string, phrase: string): boolean {
  const clean = phrase.trim()
  if (!clean) return false
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[^a-z0-9+#])${escaped}(?:$|[^a-z0-9+#])`, 'i').test(
    haystack
  )
}

