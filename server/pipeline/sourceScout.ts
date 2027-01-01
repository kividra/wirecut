import crypto from 'node:crypto'
import { Readability } from '@mozilla/readability'
import { parseHTML } from 'linkedom'
import { z } from 'zod'
import {
  MAX_CURATED_AGE_DAYS,
  MIN_LEXICAL_TERM_CHARS,
  MUTED_TERM_MIN_CHARS,
  SOURCE_TRUST,
} from '../../shared/constants.ts'
import type {
  ConnectorType,
  ScoutBroadFirehoseHint,
  ScoutCandidateResult,
  ScoutDepth,
  ScoutRequest,
  ScoutRunResponse,
  Source,
  SourceEpistemicRole,
  Topic,
} from '../../shared/types.ts'
import { fetchFromConnector } from '../connectors/community.ts'
import { discoverFeedsFromUrl } from '../connectors/rss.ts'
import { cleanHttpFetch } from '../connectors/types.ts'
import { type AppDatabase, matchesWholePhrase, STOP_WORDS } from '../db/database.ts'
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
import {
  callLlmWithWebSearch,
  isLlmConfigured,
  type WebSearchCallResult,
} from '../llm/adapter.ts'
import { assertSafeOutboundUrl } from '../security.ts'
import { buildTopicEmbeddingText } from './ranker.ts'
import { compileTopicIntent } from './topicCompiler.ts'

/**
 * Mass news mills, generic content farms, and SEO aggregators explicitly excluded
 * from profound source scouting in both prompt instructions and local verification.
 */
export const BLOCKED_SCOUT_HOSTS = new Set([
  'techcrunch.com',
  'theverge.com',
  'wired.com',
  'venturebeat.com',
  'mashable.com',
  'engadget.com',
  'gizmodo.com',
  'cnet.com',
  'zdnet.com',
  'forbes.com',
  'businessinsider.com',
  'towardsdatascience.com',
  'hackernoon.com',
  'dev.to',
  'analyticsvidhya.com',
  'geeksforgeeks.org',
  'kdnuggets.com',
  'medium.com',
  'news.google.com',
  'flipboard.com',
  'slashdot.org',
  'digg.com',
  'axios.com',
  'cnbc.com',
])

const MAX_RSS_POSTS_PER_MONTH = 45
const SCOUT_FIELD_LIMITS = {
  nameMax: 120,
  urlMin: 4,
  urlMax: 500,
  rationaleMax: 500,
  metaNoteMax: 260,
  topicNameMax: 140,
  evidenceTitleMax: 200,
  evidenceTitlesMaxCount: 8,
  blindspotSummaryMax: 800,
  anchorMindsMaxCount: 15,
} as const
const CONTEXT_MAX_ACTIVE_SOURCES = 60
const CONTEXT_MAX_MUTED_SOURCES = 30
const MS_PER_DAY = 24 * 3600 * 1000
const MIN_CADENCE_SPAN_MS = 60_000
const DAYS_PER_MONTH = 30
const WORD_PROBE_MAX_URLS = 2
const WORD_PROBE_TIMEOUT_MS = 4500
const WORD_PROBE_HTML_MAX_CHARS = 200_000
const WORD_PROBE_MIN_WORDS = 40
const DISCOVER_MAX_ATTEMPTS = 2
const SCOUT_FETCH_SAMPLE_CAP = 12
const AUDIT_SAMPLE_POSTS = 5
const SAMPLE_TITLES_RETURNED = 3
const AUDIT_SNIPPET_MAX_CHARS = 220
const SEMANTIC_ALIGN_DECIMALS = 3
const MIN_SUBPAGE_PATH_DEPTH = 2
const SCOUT_LLM_TIMEOUT_MS = 75000
const SCOUT_LLM_MAX_TOKENS = 16384
const SCOUT_PASS1_TARGET_MIN = 10
const SCOUT_PASS1_TARGET_MAX = 12
const SCOUT_PASS2_TARGET_MIN = 6
const SCOUT_PASS2_TARGET_MAX = 8
const SCOUT_MAX_UNIQUE_CANDIDATES = 18
const VERIFY_CONCURRENCY_BATCH = 4

const EpistemicRoleSchema = z.enum([
  'primary_practitioner',
  'research_frontier',
  'skeptic_contrarian',
  'artifact_stream',
])

const ConnectorHintSchema = z
  .string()
  .optional()
  .transform((val): ConnectorType | undefined => {
    const v = (val ?? '').trim().toLowerCase()
    if (
      v === 'rss' ||
      v === 'bluesky' ||
      v === 'github' ||
      v === 'arxiv' ||
      v === 'lobsters' ||
      v === 'reddit' ||
      v === 'hackernews'
    ) {
      return v
    }
    if (v === 'youtube' || v === 'substack' || v === 'blog' || v === 'atom') {
      return 'rss'
    }
    return undefined
  })

const RawScoutCandidateSchema = z.object({
  name: z
    .string()
    .min(1)
    .transform((s) => s.trim().slice(0, SCOUT_FIELD_LIMITS.nameMax)),
  authorOrOrg: z
    .string()
    .optional()
    .nullable()
    .transform((s) => (s ?? '').trim().slice(0, SCOUT_FIELD_LIMITS.nameMax)),
  siteUrl: z
    .string()
    .min(SCOUT_FIELD_LIMITS.urlMin)
    .transform((s) => s.trim().slice(0, SCOUT_FIELD_LIMITS.urlMax)),
  feedUrl: z
    .string()
    .optional()
    .nullable()
    .transform((s) => {
      const clean = (s ?? '').trim().slice(0, SCOUT_FIELD_LIMITS.urlMax)
      return clean.length > 0 ? clean : null
    }),
  connectorHint: ConnectorHintSchema,
  epistemicRole: EpistemicRoleSchema.catch('primary_practitioner'),
  rationale: z
    .string()
    .optional()
    .nullable()
    .transform(
      (s) =>
        (s ?? '').trim().slice(0, SCOUT_FIELD_LIMITS.rationaleMax) ||
        'Primary domain source.'
    ),
  blindspotCovered: z
    .string()
    .optional()
    .nullable()
    .transform((s) => (s ?? '').trim().slice(0, SCOUT_FIELD_LIMITS.metaNoteMax)),
  knownBias: z
    .string()
    .optional()
    .nullable()
    .transform((s) => (s ?? '').trim().slice(0, SCOUT_FIELD_LIMITS.metaNoteMax)),
  scope: z
    .string()
    .optional()
    .nullable()
    .transform((s): 'topic' | 'global' =>
      (s ?? '').trim().toLowerCase() === 'global' ? 'global' : 'topic'
    ),
  targetTopicName: z
    .string()
    .optional()
    .nullable()
    .transform((s) =>
      s ? s.trim().slice(0, SCOUT_FIELD_LIMITS.topicNameMax) : null
    ),
  recentEvidenceTitles: z
    .array(
      z
        .string()
        .transform((s) => s.trim().slice(0, SCOUT_FIELD_LIMITS.evidenceTitleMax))
    )
    .max(SCOUT_FIELD_LIMITS.evidenceTitlesMaxCount)
    .optional(),
})

export type RawScoutCandidate = z.infer<typeof RawScoutCandidateSchema>

interface ParsedScoutPass {
  blindspotSummary: string
  anchorMinds: string[]
  candidates: RawScoutCandidate[]
}

function parseScoutPassPayload(rawObj: unknown): ParsedScoutPass {
  const obj =
    rawObj && typeof rawObj === 'object'
      ? (rawObj as Record<string, unknown>)
      : {}
  const blindspotSummary =
    typeof obj.blindspotSummary === 'string'
      ? obj.blindspotSummary.trim().slice(0, SCOUT_FIELD_LIMITS.blindspotSummaryMax)
      : ''
  const anchorMinds = Array.isArray(obj.anchorMinds)
    ? obj.anchorMinds
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .map((x) => x.trim().slice(0, SCOUT_FIELD_LIMITS.topicNameMax))
        .slice(0, SCOUT_FIELD_LIMITS.anchorMindsMaxCount)
    : []
  const rawList = Array.isArray(obj.candidates) ? obj.candidates : []
  const candidates: RawScoutCandidate[] = []
  for (const item of rawList) {
    const parsed = RawScoutCandidateSchema.safeParse(item)
    if (parsed.success) {
      candidates.push(parsed.data)
    }
  }
  return { blindspotSummary, anchorMinds, candidates }
}

export interface BuiltScoutContext {
  targetTopics: Topic[]
  compiledSummary: Array<{
    id: string
    name: string
    description: string
    keywords: string[]
    expandedFacets: string[]
    lens: string
  }>
  existingActive: Array<{
    name: string
    connectorType: ConnectorType
    hostOrQuery: string
  }>
  mutedOrDecayed: Array<{
    name: string
    hostOrQuery: string
  }>
  positiveFeedback: Array<{
    title: string
    domain: string
    topicName: string | null
  }>
  negativeFeedback: Array<{
    title: string
    domain: string
  }>
  antiInterestsText: string
  mutedTerms: string[]
  steeringNote: string
  usedTasteHistory: boolean
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase()
  } catch {
    return ''
  }
}

export function extractJsonObjectFromText(raw: string): unknown {
  const cleaned = raw
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim()
  try {
    return JSON.parse(cleaned)
  } catch {
    // Locate outermost balanced JSON object when model includes prose around JSON
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1))
    }
    throw new Error('Scout LLM response did not contain valid JSON')
  }
}

export function buildScoutContext(
  appDb: AppDatabase,
  req: ScoutRequest
): BuiltScoutContext {
  const profile = appDb.getProfile()
  const allTopics = appDb.listTopics()
  let targetTopics: Topic[] = []
  if (req.topicId) {
    const match = allTopics.find((t) => t.id === req.topicId)
    if (match) targetTopics = [match]
  }
  if (targetTopics.length === 0) {
    targetTopics = allTopics.filter((t) => t.enabled)
  }

  const compiledSummary = targetTopics.map((t) => {
    const compiled = compileTopicIntent(t)
    return {
      id: t.id,
      name: t.name,
      description: t.description,
      keywords: t.keywords,
      expandedFacets: compiled.facets.map((f) => f.canonical),
      lens: compiled.effectiveLens,
    }
  })

  const allSources = appDb.listSources()
  const existingActive = allSources
    .filter((s) => s.status !== 'muted' && s.status !== 'decayed')
    .map((s) => ({
      name: s.name,
      connectorType: s.connectorType,
      hostOrQuery: safeHost(s.siteUrl) || safeHost(s.urlOrQuery) || s.urlOrQuery,
    }))
    .slice(0, CONTEXT_MAX_ACTIVE_SOURCES)

  const mutedOrDecayed = allSources
    .filter((s) => s.status === 'muted' || s.status === 'decayed')
    .map((s) => ({
      name: s.name,
      hostOrQuery: safeHost(s.siteUrl) || safeHost(s.urlOrQuery) || s.urlOrQuery,
    }))
    .slice(0, CONTEXT_MAX_MUTED_SOURCES)

  const includeTaste = req.includeTasteHistory !== false
  const feedback = includeTaste
    ? appDb.getScoutFeedbackContext(targetTopics.map((t) => t.id))
    : { positive: [], negative: [] }

  return {
    targetTopics,
    compiledSummary,
    existingActive,
    mutedOrDecayed,
    positiveFeedback: feedback.positive,
    negativeFeedback: feedback.negative,
    antiInterestsText: profile.antiInterestsText.trim(),
    mutedTerms: profile.mutedTerms,
    steeringNote: (req.steeringNote ?? '').trim(),
    usedTasteHistory:
      includeTaste &&
      (feedback.positive.length > 0 || feedback.negative.length > 0),
  }
}

export function identifyBroadFirehoses(
  appDb: AppDatabase,
  targetTopicIds: string[]
): ScoutBroadFirehoseHint[] {
  const topicSet = new Set(targetTopicIds)
  return appDb
    .listSources()
    .filter((s) => {
      if (s.status === 'muted' || s.status === 'pinned') return false
      const matchesScope =
        topicSet.size === 0 || !s.topicId || topicSet.has(s.topicId)
      if (!matchesScope) return false
      if (
        s.connectorType === 'hackernews' &&
        (s.urlOrQuery === 'top' ||
          s.urlOrQuery.startsWith('search:') ||
          s.urlOrQuery.startsWith('hn-topic:') ||
          s.urlOrQuery.startsWith('hn-research:'))
      ) {
        return true
      }
      if (
        s.connectorType === 'arxiv' &&
        !s.urlOrQuery.startsWith('arxiv-vetted:') &&
        s.urlOrQuery.includes(',')
      ) {
        return true
      }
      if (s.connectorType === 'lobsters' && s.urlOrQuery === 'hottest') {
        return true
      }
      return false
    })
    .map((s) => ({
      sourceId: s.id,
      name: s.name,
      connectorType: s.connectorType,
      urlOrQuery: s.urlOrQuery,
    }))
}

function buildPass1Prompts(ctx: BuiltScoutContext): {
  system: string
  user: string
} {
  const system = `You are a rigorous, anti-hype Research & Primary-Source Scout for Wirecut, a personal continuous reading feed.
Your goal is to use LIVE WEB SEARCH to find PROFOUND, PRIMARY, non-obvious open-web sources — NOT SEO listicles, NOT pop-tech journalism, and NOT generic news aggregators.

STRICT QUALITY RULES:
1. Prefer primary minds, active researchers, staff/principal engineers, independent Substacks/personal blogs, research labs, technical YouTube channels, open Bluesky practitioner accounts, foundational GitHub repo release streams, and specialist communities (Lobsters tags, niche subreddits, targeted ArXiv categories). Only recommend an ArXiv category if that category actively publishes papers in the user's discipline (never force non-ArXiv fields like archaeology, law, or history into unrelated categories such as physics.soc-ph).
2. NEVER recommend mass tech news mills or content farms: TechCrunch, The Verge, Wired, VentureBeat, Forbes, Business Insider, Mashable, Medium generic, Towards Data Science, Dev.to, HackerNoon, Analytics Vidhya, GeeksforGeeks, KDnuggets, Google News, or press-release wires. Also avoid agency-wide or university-wide general newsroom feeds (e.g. an entire agency's catch-all press feed) when only a tiny fraction of posts cover the user's discipline; prefer division/lab-specific feeds, specialist journals, or practitioner publications.
3. Cover ALL 4 epistemic roles across your shortlist so the reader has zero blindspots:
   - "primary_practitioner": individual builders/practitioners writing first-hand technical essays, post-mortems, or lab notes
   - "research_frontier": active research groups, faculty/researcher blogs, or targeted ArXiv category/author streams
   - "skeptic_contrarian": rigorous critics, benchmark reproducers, failure analysts, or structural/economic thinkers pushing back on hype
   - "artifact_stream": foundational GitHub repositories (releases), active Bluesky practitioner handles, technical lecture YouTube channels, or tight specialist forums
4. NEVER duplicate domains or sources already in existingActive or mutedOrDecayed.
5. Respect the reader's intellectual altitude (inferred from positiveFeedback) and strictly avoid topics/styles matching antiInterestsText or negativeFeedback.
6. Every URL MUST be a real, currently active public website, RSS/Atom feed, Substack, Bluesky profile (https://bsky.app/profile/<handle>), GitHub repo (https://github.com/owner/repo), YouTube channel, Lobsters tag, subreddit, or ArXiv list URL verified via search. Never invent fake URLs.
7. For every source, explicitly state its known selection bias / perspective tradeoff honestly.

Return ONLY valid JSON matching this exact schema (no markdown fences, no commentary outside JSON):
{
  "blindspotSummary": "1-2 concise sentences identifying what angles or voices are currently missing from the reader's existing sources.",
  "anchorMinds": ["Name 1 (org/domain)", "Name 2 (org/domain)"],
  "candidates": [
    {
      "name": "Human-readable source name",
      "authorOrOrg": "Author or lab/organization name",
      "siteUrl": "https://...",
      "feedUrl": "https://... (optional direct RSS/Atom URL if confirmed, else null)",
      "connectorHint": "rss | bluesky | github | arxiv | lobsters | reddit",
      "epistemicRole": "primary_practitioner | research_frontier | skeptic_contrarian | artifact_stream",
      "rationale": "1-2 concrete sentences on WHY this source is profound (credentials, primary work, concrete depth).",
      "blindspotCovered": "Short phrase naming the exact angle/blindspot this fills.",
      "knownBias": "Honest 1-sentence caveat about this source's bias or cadence tradeoff.",
      "scope": "topic | global (use global for polymath/cross-domain writers, topic for specialists)",
      "targetTopicName": "Name of best matching topic from targetTopics",
      "recentEvidenceTitles": ["Actual recent post title 1", "Actual recent post title 2"]
    }
  ]
}`

  const user = JSON.stringify(
    {
      task: `Search the live web for ${SCOUT_PASS1_TARGET_MIN}-${SCOUT_PASS1_TARGET_MAX} profound, primary, non-obvious sources across all 4 epistemic roles.`,
      targetTopics: ctx.compiledSummary,
      existingActiveSources: ctx.existingActive,
      mutedOrDecayedAvoid: ctx.mutedOrDecayed,
      positiveFeedbackAltitude: ctx.positiveFeedback,
      negativeFeedbackAvoid: ctx.negativeFeedback,
      antiInterestsText: ctx.antiInterestsText,
      mutedTerms: ctx.mutedTerms,
      userSteeringNote: ctx.steeringNote || undefined,
    },
    null,
    2
  )

  return { system, user }
}

function buildPass2Prompts(
  ctx: BuiltScoutContext,
  pass1: ParsedScoutPass
): { system: string; user: string } {
  const system = `You are executing Pass 2 (Peer-Citation & Deep Tributary Expansion) of Wirecut's profound source scout.
Pass 1 already found well-known anchor minds. Your job in Pass 2 is to search the live web for SECOND-DEGREE PROFOUND SOURCES that NEVER appear on "Top 10 Blogs" SEO lists:
- Who do the Pass 1 anchor minds link in their blogrolls, cite in their deep essays, or debate with?
- Which independent researchers, under-the-radar engineering blogs, skeptic voices, active Bluesky practitioner accounts (https://bsky.app/profile/<handle>), or foundational GitHub repositories cover the blindspots Pass 1 identified?
- Avoid ALL duplicates from Pass 1, existingActiveSources, mutedOrDecayedAvoid, and ALL pop-tech news mills (TechCrunch, The Verge, Medium, Towards Data Science, Dev.to, etc.).

Return ONLY valid JSON matching:
{
  "blindspotSummary": "Optional refinement of remaining blindspots covered by Pass 2.",
  "anchorMinds": [],
  "candidates": [
    {
      "name": "...",
      "authorOrOrg": "...",
      "siteUrl": "https://...",
      "feedUrl": "https://... or null",
      "connectorHint": "rss | bluesky | github | arxiv | lobsters | reddit",
      "epistemicRole": "primary_practitioner | research_frontier | skeptic_contrarian | artifact_stream",
      "rationale": "...",
      "blindspotCovered": "...",
      "knownBias": "...",
      "scope": "topic | global",
      "targetTopicName": "...",
      "recentEvidenceTitles": ["..."]
    }
  ]
}`

  const user = JSON.stringify(
    {
      task: `Find ${SCOUT_PASS2_TARGET_MIN}-${SCOUT_PASS2_TARGET_MAX} deeper second-degree primary sources, peer-cited blogs, contrarians, Bluesky practitioners, or foundational repos not already in Pass 1.`,
      targetTopics: ctx.compiledSummary,
      pass1BlindspotSummary: pass1.blindspotSummary,
      pass1AnchorMinds: pass1.anchorMinds,
      pass1AlreadyFound: pass1.candidates.map((c) => ({
        name: c.name,
        host: safeHost(c.siteUrl),
        role: c.epistemicRole,
      })),
      existingActiveSources: ctx.existingActive,
      mutedOrDecayedAvoid: ctx.mutedOrDecayed,
      positiveFeedbackAltitude: ctx.positiveFeedback,
      antiInterestsText: ctx.antiInterestsText,
      userSteeringNote: ctx.steeringNote || undefined,
    },
    null,
    2
  )

  return { system, user }
}

function computeCadenceMetrics(publishedDates: string[]): {
  postsPerMonth: number | null
  daysSinceLatest: number | null
} {
  const nowMs = Date.now()
  const timestamps = publishedDates
    .map((iso) => new Date(iso).getTime())
    .filter((ms) => Number.isFinite(ms) && ms > 0 && ms <= nowMs + MS_PER_DAY)
    .sort((a, b) => b - a)

  if (timestamps.length === 0) {
    return { postsPerMonth: null, daysSinceLatest: null }
  }

  const latestMs = timestamps[0]
  const daysSinceLatest = Math.max(
    0,
    Math.round((nowMs - latestMs) / MS_PER_DAY)
  )

  if (timestamps.length < 2) {
    return { postsPerMonth: null, daysSinceLatest }
  }

  const oldestMs = timestamps[timestamps.length - 1]
  // Feeds with missing or identical fallback timestamps cannot yield a reliable cadence
  if (latestMs - oldestMs < MIN_CADENCE_SPAN_MS) {
    return { postsPerMonth: null, daysSinceLatest }
  }
  const spanDays = Math.max(1, (latestMs - oldestMs) / MS_PER_DAY)
  const postsPerMonth = Number(
    (((timestamps.length - 1) / spanDays) * DAYS_PER_MONTH).toFixed(1)
  )
  return { postsPerMonth, daysSinceLatest }
}

async function probeAverageArticleWords(urls: string[]): Promise<number | null> {
  const sampleUrls = urls
    .filter(
      (u) =>
        u.startsWith('http') &&
        !/\.(pdf|png|jpg|jpeg|mp4|zip)($|\?)/i.test(u) &&
        !u.includes('youtube.com/watch')
    )
    .slice(0, WORD_PROBE_MAX_URLS)

  if (sampleUrls.length === 0) return null

  const counts: number[] = []
  await Promise.all(
    sampleUrls.map(async (u) => {
      try {
        await assertSafeOutboundUrl(u)
        const res = await cleanHttpFetch(u, {
          accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
          timeoutMs: WORD_PROBE_TIMEOUT_MS,
        })
        if (!res.ok) return
        const ct = (res.headers.get('content-type') ?? '').toLowerCase()
        if (!ct.includes('html')) return
        const html = (await res.text()).slice(0, WORD_PROBE_HTML_MAX_CHARS)
        const { document } = parseHTML(html)
        const parsed = new Readability(document).parse()
        const text = (parsed?.textContent ?? '').trim()
        const words = text.split(/\s+/).filter(Boolean).length
        if (words >= WORD_PROBE_MIN_WORDS) counts.push(words)
      } catch {
        // non-fatal probe error
      }
    })
  )

  if (counts.length === 0) return null
  return Math.round(counts.reduce((a, b) => a + b, 0) / counts.length)
}

export async function verifyAndAuditScoutCandidate(
  appDb: AppDatabase,
  raw: RawScoutCandidate,
  ctx: BuiltScoutContext,
  existingKeys: Set<string>,
  existingHosts: Set<string>,
  topicVectors: Map<string, Float32Array>,
  antiVector: Float32Array | null
): Promise<ScoutCandidateResult> {
  const id = crypto.randomUUID()
  const siteHost = safeHost(raw.siteUrl) || safeHost(raw.feedUrl ?? '')
  const matchedTopic =
    ctx.targetTopics.find(
      (t) =>
        raw.targetTopicName &&
        t.name.toLowerCase() === raw.targetTopicName.toLowerCase()
    ) ??
    ctx.targetTopics[0] ??
    null

  const baseResult = (
    overrides: Partial<ScoutCandidateResult>
  ): ScoutCandidateResult => ({
    id,
    name: raw.name.trim(),
    authorOrOrg: (raw.authorOrOrg || raw.name).trim(),
    connectorType: raw.connectorHint ?? 'rss',
    urlOrQuery: raw.feedUrl?.trim() || raw.siteUrl.trim(),
    siteUrl: raw.siteUrl.trim(),
    epistemicRole: raw.epistemicRole,
    rationale: raw.rationale.trim(),
    blindspotCovered:
      raw.blindspotCovered?.trim() || formatRoleFallback(raw.epistemicRole),
    knownBias:
      raw.knownBias?.trim() ||
      'Primary source reflects its author or organization perspective.',
    recommendedScope: raw.scope === 'global' || ctx.targetTopics.length > 1 ? raw.scope : 'topic',
    recommendedTopicId: raw.scope === 'global' ? null : (matchedTopic?.id ?? null),
    recommendedTopicName:
      raw.scope === 'global' ? null : (matchedTopic?.name ?? null),
    status: 'unreachable',
    rejectionReason: null,
    verifiedPostsPerMonth: null,
    daysSinceLatestPost: null,
    verifiedAvgWords: null,
    sampleTitles: [],
    semanticAlignment: null,
    antiInterestWarning: null,
    ...overrides,
  })

  // 1. Hard news-mill / content-farm rejection
  if (
    siteHost &&
    (BLOCKED_SCOUT_HOSTS.has(siteHost) ||
      Array.from(BLOCKED_SCOUT_HOSTS).some((b) => siteHost.endsWith(`.${b}`)))
  ) {
    return baseResult({
      status: 'rejected_low_quality',
      rejectionReason: `Blocked pop-tech news mill or content farm (${siteHost})`,
    })
  }

  // 2. Discover concrete working protocol / feed (SSRF-safe)
  const probeTargets = Array.from(
    new Set(
      [raw.feedUrl?.trim(), raw.siteUrl.trim()].filter(
        (u): u is string => Boolean(u && u.length >= SCOUT_FIELD_LIMITS.urlMin)
      )
    )
  )

  let resolved: {
    connectorType: ConnectorType
    name: string
    urlOrQuery: string
    siteUrl: string
  } | null = null

  for (const target of probeTargets) {
    for (let attempt = 0; attempt < DISCOVER_MAX_ATTEMPTS; attempt += 1) {
      try {
        const discovered = await discoverFeedsFromUrl(target)
        if (discovered.length > 0) {
          const best = discovered[0]
          resolved = {
            connectorType: best.connectorType,
            name: raw.name.trim() || best.name,
            urlOrQuery: best.urlOrQuery,
            siteUrl: best.siteUrl || raw.siteUrl.trim(),
          }
          break
        }
        // Only retry if an explicit feed URL returned empty (transient timeout/blip)
        if (attempt === 0 && /\.(?:xml|rss|atom|json)(?:\?|$)/i.test(target)) {
          continue
        }
        break
      } catch {
        if (attempt === 0) continue
      }
    }
    if (resolved) break
  }

  if (!resolved) {
    return baseResult({
      status: 'unreachable',
      rejectionReason:
        'Could not verify a live RSS/Atom/Bluesky/GitHub/ArXiv/Reddit/Lobsters feed at this URL.',
    })
  }

  // 3. Duplicate check against user's existing sources
  const key = `${resolved.connectorType}::${resolved.urlOrQuery.toLowerCase()}`
  const resolvedHost = safeHost(resolved.siteUrl) || safeHost(resolved.urlOrQuery)
  const isRssDuplicateHost =
    resolved.connectorType === 'rss' &&
    resolvedHost &&
    !resolvedHost.endsWith('github.com') &&
    !resolvedHost.endsWith('youtube.com') &&
    !resolvedHost.endsWith('substack.com') &&
    existingHosts.has(resolvedHost)

  if (existingKeys.has(key) || isRssDuplicateHost) {
    return baseResult({
      connectorType: resolved.connectorType,
      urlOrQuery: resolved.urlOrQuery,
      siteUrl: resolved.siteUrl,
      status: 'duplicate',
      rejectionReason: 'Already in your Wirecut sources.',
    })
  }

  // 4. Live fetch recent items to audit health, cadence, word depth, and semantic fit
  const tempSource: Source = {
    id: `scout-probe-${id}`,
    connectorType: resolved.connectorType,
    name: resolved.name,
    urlOrQuery: resolved.urlOrQuery,
    siteUrl: resolved.siteUrl,
    topicId: matchedTopic?.id ?? null,
    status: 'trial',
    trustScore: SOURCE_TRUST.trial,
    discoveryReason: null,
    staged: false,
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

  let sampleItems: Awaited<ReturnType<typeof fetchFromConnector>>['items'] = []
  try {
    const fetched = await fetchFromConnector(tempSource)
    sampleItems = fetched.items.slice(0, SCOUT_FETCH_SAMPLE_CAP)
  } catch (err) {
    return baseResult({
      connectorType: resolved.connectorType,
      urlOrQuery: resolved.urlOrQuery,
      siteUrl: resolved.siteUrl,
      status: 'unreachable',
      rejectionReason: `Feed fetch failed: ${
        err instanceof Error ? err.message : 'network error'
      }`,
    })
  }

  if (sampleItems.length === 0) {
    return baseResult({
      connectorType: resolved.connectorType,
      urlOrQuery: resolved.urlOrQuery,
      siteUrl: resolved.siteUrl,
      status: 'rejected_low_quality',
      rejectionReason:
        resolved.connectorType === 'rss'
          ? `No posts published in the last ${MAX_CURATED_AGE_DAYS} days (feed appears dormant).`
          : 'Feed parsed cleanly but returned 0 recent items.',
    })
  }

  const { postsPerMonth, daysSinceLatest } = computeCadenceMetrics(
    sampleItems.map((it) => it.publishedAt)
  )

  if (daysSinceLatest !== null && daysSinceLatest > MAX_CURATED_AGE_DAYS) {
    return baseResult({
      connectorType: resolved.connectorType,
      urlOrQuery: resolved.urlOrQuery,
      siteUrl: resolved.siteUrl,
      status: 'rejected_low_quality',
      verifiedPostsPerMonth: postsPerMonth,
      daysSinceLatestPost: daysSinceLatest,
      sampleTitles: sampleItems
        .slice(0, SAMPLE_TITLES_RETURNED)
        .map((it) => it.title),
      rejectionReason: `Appears abandoned (last published ${daysSinceLatest} days ago).`,
    })
  }

  if (
    resolved.connectorType === 'rss' &&
    postsPerMonth !== null &&
    postsPerMonth > MAX_RSS_POSTS_PER_MONTH
  ) {
    return baseResult({
      connectorType: resolved.connectorType,
      urlOrQuery: resolved.urlOrQuery,
      siteUrl: resolved.siteUrl,
      status: 'rejected_low_quality',
      verifiedPostsPerMonth: postsPerMonth,
      daysSinceLatestPost: daysSinceLatest,
      sampleTitles: sampleItems
        .slice(0, SAMPLE_TITLES_RETURNED)
        .map((it) => it.title),
      rejectionReason: `High-volume firehose (~${postsPerMonth} posts/month exceeds calm source cap).`,
    })
  }

  // Body word-depth check on recent RSS posts
  const verifiedAvgWords =
    resolved.connectorType === 'rss'
      ? await probeAverageArticleWords(sampleItems.map((it) => it.url))
      : null

  // Local ONNX semantic fit + anti-interest collision check against actual recent posts
  const auditSlice = sampleItems.slice(0, AUDIT_SAMPLE_POSTS)
  let semanticAlignment: number | null = null
  let antiInterestWarning: string | null = null
  let bestMatchedTopic = matchedTopic

  if (topicVectors.size > 0) {
    try {
      const profile = appDb.getProfile()
      const texts = auditSlice.map(
        (it) => `${it.title}. ${(it.snippet || '').slice(0, AUDIT_SNIPPET_MAX_CHARS)}`
      )
      const { vectors } = await embedTexts(
        texts,
        profile.embeddingConfig,
        profile.llmConfig
      )

      const perTopicBest = new Map<string, number[]>()
      const antiSims: number[] = []
      for (const vec of vectors) {
        for (const t of ctx.targetTopics) {
          const tVec = topicVectors.get(t.id)
          if (!tVec) continue
          const sim = cosineSimilarity(vec, tVec)
          const arr = perTopicBest.get(t.id) ?? []
          arr.push(sim)
          perTopicBest.set(t.id, arr)
        }
        if (antiVector) {
          antiSims.push(cosineSimilarity(vec, antiVector))
        }
      }

      let topTopicScore = 0
      for (const t of ctx.targetTopics) {
        const scores = (perTopicBest.get(t.id) ?? []).sort((a, b) => b - a)
        if (scores.length === 0) continue
        // Median across sampled posts resists both single off-topic outliers and single lucky hits
        const median = scores[Math.floor(scores.length / 2)]
        if (median > topTopicScore) {
          topTopicScore = median
          bestMatchedTopic = t
        }
      }

      const meanAntiSim =
        antiSims.length > 0
          ? antiSims.reduce((s, v) => s + v, 0) / antiSims.length
          : 0

      const mutedHitInSamples =
        ctx.mutedTerms.length > 0 &&
        auditSlice.some((it) => {
          const hay = `${it.title} ${it.snippet || ''}`.toLowerCase()
          return ctx.mutedTerms.some(
            (m) =>
              m.trim().length >= MUTED_TERM_MIN_CHARS &&
              hay.includes(m.trim().toLowerCase())
          )
        })

      semanticAlignment = Number(topTopicScore.toFixed(SEMANTIC_ALIGN_DECIMALS))
      if (mutedHitInSamples) {
        antiInterestWarning =
          'Recent posts match your muted terms — review sample titles before adding.'
      } else if (antiVector && bestMatchedTopic && meanAntiSim > topTopicScore) {
        // Only run a pairwise Cross-Encoder check when bi-encoder anti-interest similarity
        // exceeds topic similarity, eliminating raw-cosine margin magic numbers.
        try {
          const ceModel =
            profile.embeddingConfig.crossEncoderModel ||
            DEFAULT_CROSS_ENCODER_MODEL
          const topicQuery = `${bestMatchedTopic.name}. ${bestMatchedTopic.description}`.trim()
          const sampleDocs = texts
          const [topicCe, antiCe] = await Promise.all([
            scorePairsWithCrossEncoder(
              sampleDocs.map((doc) => ({ query: topicQuery, document: doc })),
              ceModel
            ),
            scorePairsWithCrossEncoder(
              sampleDocs.map((doc) => ({
                query: ctx.antiInterestsText,
                document: doc,
              })),
              ceModel
            ),
          ])
          const meanTopicCe =
            topicCe.reduce((s, v) => s + v, 0) / Math.max(1, topicCe.length)
          const meanAntiCe =
            antiCe.reduce((s, v) => s + v, 0) / Math.max(1, antiCe.length)
          if (meanAntiCe > meanTopicCe && meanAntiCe >= CROSS_ENCODER_ACCEPT_PROB) {
            antiInterestWarning =
              'Recent posts overlap with your anti-interests — review sample titles before adding.'
          }
        } catch {
          // Non-fatal if Cross-Encoder unavailable
        }
      }
    } catch {
      // Non-fatal if embeddings unavailable
    }
  }

  // Guard against mismatched broad category feeds (e.g. an unrelated ArXiv category)
  // or sub-page URLs whose RSS autodiscovery silently fell back to a site-wide root feed (/feed).
  const isBroadCategoryConnector =
    resolved.connectorType === 'arxiv' ||
    resolved.connectorType === 'reddit' ||
    resolved.connectorType === 'lobsters'
  let isRootFallbackRss = false
  if (resolved.connectorType === 'rss') {
    try {
      const sitePathDepth = new URL(raw.siteUrl).pathname
        .split('/')
        .filter(Boolean).length
      const feedPath = new URL(resolved.urlOrQuery).pathname
        .toLowerCase()
        .replace(/\/+$/, '')
      const isGenericRootFeed =
        feedPath === '/feed' ||
        feedPath === '/rss' ||
        feedPath === '/rss.xml' ||
        feedPath === '/atom.xml' ||
        feedPath === '/news/rss.xml' ||
        feedPath === '/news-events/news/rss.xml'
      isRootFallbackRss =
        sitePathDepth >= MIN_SUBPAGE_PATH_DEPTH && isGenericRootFeed
    } catch {
      isRootFallbackRss = false
    }
  }

  if ((isBroadCategoryConnector || isRootFallbackRss) && bestMatchedTopic) {
    const topicTerms = Array.from(
      new Set(
        `${bestMatchedTopic.name} ${bestMatchedTopic.keywords.join(' ')}`
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter((w) => w.length >= MIN_LEXICAL_TERM_CHARS && !STOP_WORDS.has(w))
      )
    )
    const sampleCorpus = auditSlice
      .map((it) => `${it.title} ${it.snippet || ''}`)
      .join(' ')
      .toLowerCase()
    const hasLexicalHit = topicTerms.some((term) =>
      matchesWholePhrase(sampleCorpus, term)
    )

    if (!hasLexicalHit && topicTerms.length > 0) {
      let maxCeProb: number | null = null
      try {
        const profile = appDb.getProfile()
        const ceModel =
          profile.embeddingConfig.crossEncoderModel ||
          DEFAULT_CROSS_ENCODER_MODEL
        const query = `${bestMatchedTopic.name}. ${bestMatchedTopic.description}`.trim()
        const probs = await scorePairsWithCrossEncoder(
          auditSlice.map((it) => ({
            query,
            document: `${it.title}. ${(it.snippet || '').slice(
              0,
              AUDIT_SNIPPET_MAX_CHARS
            )}`,
          })),
          ceModel
        )
        maxCeProb = probs.length > 0 ? Math.max(...probs) : null
      } catch {
        // Non-fatal if Cross-Encoder unavailable
      }

      // Reject when zero sampled posts match lexically AND none cross the natural logit >= 0 (0.5) boundary
      if (maxCeProb !== null && maxCeProb < CROSS_ENCODER_ACCEPT_PROB) {
        return baseResult({
          connectorType: resolved.connectorType,
          name: resolved.name,
          urlOrQuery: resolved.urlOrQuery,
          siteUrl: resolved.siteUrl,
          status: 'rejected_low_quality',
          verifiedPostsPerMonth: postsPerMonth,
          daysSinceLatestPost: daysSinceLatest,
          verifiedAvgWords,
          sampleTitles: sampleItems
            .slice(0, SAMPLE_TITLES_RETURNED)
            .map((it) => it.title),
          semanticAlignment,
          rejectionReason: isRootFallbackRss
            ? 'Resolved to a site-wide root feed whose recent posts do not cover your topic.'
            : 'Recent items in this category feed do not appear to cover your topic.',
        })
      }
    }
  }

  return baseResult({
    connectorType: resolved.connectorType,
    name: resolved.name,
    urlOrQuery: resolved.urlOrQuery,
    siteUrl: resolved.siteUrl,
    recommendedTopicId:
      raw.scope === 'global' ? null : (bestMatchedTopic?.id ?? null),
    recommendedTopicName:
      raw.scope === 'global' ? null : (bestMatchedTopic?.name ?? null),
    status: 'verified',
    verifiedPostsPerMonth: postsPerMonth,
    daysSinceLatestPost: daysSinceLatest,
    verifiedAvgWords,
    sampleTitles: sampleItems
      .slice(0, SAMPLE_TITLES_RETURNED)
      .map((it) => it.title),
    semanticAlignment,
    antiInterestWarning,
  })
}

function formatRoleFallback(role: SourceEpistemicRole): string {
  switch (role) {
    case 'primary_practitioner':
      return 'First-hand practitioner perspective'
    case 'research_frontier':
      return 'Primary research frontier coverage'
    case 'skeptic_contrarian':
      return 'Critical / contrarian counterpoint'
    case 'artifact_stream':
      return 'Primary releases & practitioner stream'
  }
}

export interface ScoutDeps {
  callLlm?: typeof callLlmWithWebSearch
  verifyCandidate?: typeof verifyAndAuditScoutCandidate
}

export async function runWebSearchScout(
  appDb: AppDatabase,
  req: ScoutRequest,
  deps?: ScoutDeps
): Promise<ScoutRunResponse> {
  const startMs = Date.now()
  const profile = appDb.getProfile()
  if (!isLlmConfigured(profile.llmConfig)) {
    throw new Error(
      'Configure a Web-Search LLM API key in Settings (e.g. OpenRouter :online, Gemini Search Grounding, or Perplexity Sonar) before scouting sources.'
    )
  }

  const ctx = buildScoutContext(appDb, req)
  if (ctx.targetTopics.length === 0) {
    throw new Error('Enable or select at least one topic before scouting sources.')
  }

  const depth: ScoutDepth = req.depth === 'fast' ? 'fast' : 'deep'
  const callLlm = deps?.callLlm ?? callLlmWithWebSearch
  const verifyFn = deps?.verifyCandidate ?? verifyAndAuditScoutCandidate
  const overrideModel = req.model?.trim()
  const effectiveLlmConfig = overrideModel
    ? { ...profile.llmConfig, model: overrideModel }
    : profile.llmConfig

  // Pass 1: Multi-angle web search across all 4 epistemic roles
  const pass1Prompts = buildPass1Prompts(ctx)
  const res1: WebSearchCallResult = await callLlm(
    effectiveLlmConfig,
    pass1Prompts.system,
    pass1Prompts.user,
    { timeoutMs: SCOUT_LLM_TIMEOUT_MS, maxTokens: SCOUT_LLM_MAX_TOKENS }
  )
  const parsed1 = parseScoutPassPayload(extractJsonObjectFromText(res1.text))

  let combinedCandidates: RawScoutCandidate[] = [...parsed1.candidates]
  let blindspotSummary = parsed1.blindspotSummary
  let usedWebSearch = res1.usedWebSearch

  // Pass 2 (Deep mode): Peer-citation & blogroll expansion for second-degree profound sources
  if (depth === 'deep' && parsed1.candidates.length > 0) {
    try {
      const pass2Prompts = buildPass2Prompts(ctx, parsed1)
      const res2 = await callLlm(
        effectiveLlmConfig,
        pass2Prompts.system,
        pass2Prompts.user,
        { timeoutMs: SCOUT_LLM_TIMEOUT_MS, maxTokens: SCOUT_LLM_MAX_TOKENS }
      )
      usedWebSearch = usedWebSearch || res2.usedWebSearch
      const parsed2 = parseScoutPassPayload(
        extractJsonObjectFromText(res2.text)
      )
      if (parsed2.blindspotSummary && !blindspotSummary) {
        blindspotSummary = parsed2.blindspotSummary
      }
      combinedCandidates = [...combinedCandidates, ...parsed2.candidates]
    } catch (err) {
      console.warn(
        '[Wirecut] Deep scout Pass 2 failed; proceeding with Pass 1 results:',
        err instanceof Error ? err.message : err
      )
    }
  }

  // Deduplicate raw LLM candidates by siteUrl / feedUrl before live probing
  const seenRaw = new Set<string>()
  const uniqueRaw: RawScoutCandidate[] = []
  for (const c of combinedCandidates) {
    const norm = (c.feedUrl || c.siteUrl).trim().toLowerCase().replace(/\/+$/, '')
    if (!norm || seenRaw.has(norm)) continue
    seenRaw.add(norm)
    uniqueRaw.push(c)
    if (uniqueRaw.length >= SCOUT_MAX_UNIQUE_CANDIDATES) break
  }

  // Prepare local ONNX topic & anti-interest vectors for semantic alignment auditing
  const effCfg = resolveEffectiveEmbeddingConfig(
    profile.embeddingConfig,
    profile.llmConfig
  )
  const modelId = getEmbeddingModelId(effCfg)
  const cachedTopics = appDb.getEmbeddingsMap('topic', modelId)
  const topicVectors = new Map<string, Float32Array>()
  const missingTopics: Array<{ t: Topic; text: string; hash: string }> = []
  for (const t of ctx.targetTopics) {
    const text = buildTopicEmbeddingText(t)
    const hash = hashContent(text)
    const hit = cachedTopics.get(t.id)
    if (hit && hit.contentHash === hash) {
      topicVectors.set(t.id, hit.vector)
    } else {
      missingTopics.push({ t, text, hash })
    }
  }

  let antiVector: Float32Array | null = null
  try {
    if (missingTopics.length > 0) {
      const emb = await embedTexts(
        missingTopics.map((m) => m.text),
        profile.embeddingConfig,
        profile.llmConfig,
        'query'
      )
      appDb.saveEmbeddingsBatch(
        missingTopics.map((m, idx) => ({
          entityType: 'topic',
          entityId: m.t.id,
          modelId: emb.modelId,
          contentHash: m.hash,
          vector: emb.vectors[idx],
        }))
      )
      missingTopics.forEach((m, idx) => topicVectors.set(m.t.id, emb.vectors[idx]))
    }
    if (ctx.antiInterestsText.trim().length > 0) {
      const antiRes = await embedTexts(
        [ctx.antiInterestsText],
        profile.embeddingConfig,
        profile.llmConfig,
        'query'
      )
      antiVector = antiRes.vectors[0] ?? null
    }
  } catch {
    // Non-fatal; continue live verification without semantic score
  }

  const allSources = appDb.listSources()
  const existingKeys = new Set(
    allSources.map((s) => `${s.connectorType}::${s.urlOrQuery.toLowerCase()}`)
  )
  const existingHosts = new Set<string>()
  for (const s of allSources) {
    const h1 = safeHost(s.siteUrl)
    const h2 = safeHost(s.urlOrQuery)
    if (h1) existingHosts.add(h1)
    if (h2) existingHosts.add(h2)
  }

  // Verify candidates in bounded concurrent batches
  const audited: ScoutCandidateResult[] = []
  for (let i = 0; i < uniqueRaw.length; i += VERIFY_CONCURRENCY_BATCH) {
    const slice = uniqueRaw.slice(i, i + VERIFY_CONCURRENCY_BATCH)
    const batchResults = await Promise.all(
      slice.map((cand) =>
        verifyFn(
          appDb,
          cand,
          ctx,
          existingKeys,
          existingHosts,
          topicVectors,
          antiVector
        )
      )
    )
    audited.push(...batchResults)
  }

  // Deduplicate verified candidates that resolved to the same underlying feed URL
  const verifiedSeen = new Set<string>()
  const verified: ScoutCandidateResult[] = []
  const discarded: ScoutCandidateResult[] = []

  for (const item of audited) {
    if (item.status === 'verified') {
      const k = `${item.connectorType}::${item.urlOrQuery.toLowerCase()}`
      if (verifiedSeen.has(k)) continue
      verifiedSeen.add(k)
      verified.push(item)
    } else {
      discarded.push(item)
    }
  }

  // Sort verified cleanly: no anti-interest warning first, then highest semantic fit, then depth
  verified.sort((a, b) => {
    const warnDelta =
      (a.antiInterestWarning ? 1 : 0) - (b.antiInterestWarning ? 1 : 0)
    if (warnDelta !== 0) return warnDelta
    const semDelta = (b.semanticAlignment ?? 0) - (a.semanticAlignment ?? 0)
    if (semDelta !== 0) return semDelta
    return (b.verifiedAvgWords ?? 0) - (a.verifiedAvgWords ?? 0)
  })

  return {
    provider: profile.llmConfig.provider,
    model: res1.model,
    usedWebSearch,
    depth,
    contextSummary: {
      topicNames: ctx.targetTopics.map((t) => t.name),
      existingSourceCount: ctx.existingActive.length,
      mutedSourceCount: ctx.mutedOrDecayed.length,
      positiveSampleCount: ctx.positiveFeedback.length,
      negativeSampleCount: ctx.negativeFeedback.length,
      usedTasteHistory: ctx.usedTasteHistory,
    },
    blindspotSummary:
      blindspotSummary ||
      `Scouted multi-angle primary sources for ${ctx.targetTopics
        .map((t) => t.name)
        .join(', ')}.`,
    verified,
    discarded,
    broadFirehoses: identifyBroadFirehoses(
      appDb,
      ctx.targetTopics.map((t) => t.id)
    ),
    durationMs: Date.now() - startMs,
  }
}
