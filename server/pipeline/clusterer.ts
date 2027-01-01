import crypto from 'node:crypto'
import { SNIPPET_MIN_CHARS } from '../../shared/constants.ts'
import type { Source } from '../../shared/types.ts'
import type { RawFetchedItem } from '../connectors/types.ts'
import type { AppDatabase } from '../db/database.ts'

const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'ref',
  'ref_src',
  'fbclid',
  'gclid',
  'mc_cid',
  'mc_eid',
  'ck_subscriber_id',
  's',
])

export function canonicalizeUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl.trim())
    u.hash = ''

    if (u.protocol === 'http:') {
      u.protocol = 'https:'
    }

    u.hostname = u.hostname.toLowerCase().replace(/^www\./, '')
    if (u.hostname === 'old.reddit.com') {
      u.hostname = 'reddit.com'
    }

    // Normalize ArXiv PDF URLs to canonical abstract URLs
    if (u.hostname === 'arxiv.org' && u.pathname.startsWith('/pdf/')) {
      u.pathname = u.pathname
        .replace(/^\/pdf\//, '/abs/')
        .replace(/\.pdf$/i, '')
    }
    // Strip ArXiv version suffix v1/v2 so discussion links and feed links coalesce
    if (u.hostname === 'arxiv.org' && u.pathname.startsWith('/abs/')) {
      u.pathname = u.pathname.replace(/v\d+$/i, '')
    }

    for (const key of Array.from(u.searchParams.keys())) {
      if (
        TRACKING_PARAMS.has(key.toLowerCase()) ||
        key.toLowerCase().startsWith('utm_')
      ) {
        u.searchParams.delete(key)
      }
    }
    u.searchParams.sort()

    if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
      u.pathname = u.pathname.replace(/\/+$/, '')
    }

    return u.toString()
  } catch {
    return rawUrl.trim()
  }
}

const MIN_TITLE_TOKEN_CHARS = 3
const MIN_JACCARD_TOKENS = 4
const FUZZY_WINDOW_MS = 72 * 3600 * 1000
const RECENT_CLUSTER_SCAN_LIMIT = 400
const TITLE_JACCARD_MERGE_THRESHOLD = 0.75

function normalizeTitleTokens(title: string): Set<string> {
  const cleaned = title
    .toLowerCase()
    .replace(/^\[paper\]\s*/i, '')
    .replace(/\b(show hn|ask hn|tell hn|launch hn):?\s*/gi, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= MIN_TITLE_TOKEN_CHARS)

  return new Set(cleaned)
}

export function titleJaccardSimilarity(a: string, b: string): number {
  const setA = normalizeTitleTokens(a)
  const setB = normalizeTitleTokens(b)
  if (setA.size < MIN_JACCARD_TOKENS || setB.size < MIN_JACCARD_TOKENS) {
    return 0
  }

  let intersection = 0
  for (const token of setA) {
    if (setB.has(token)) intersection += 1
  }
  const union = setA.size + setB.size - intersection
  return union === 0 ? 0 : intersection / union
}

export function ingestSourceItems(
  appDb: AppDatabase,
  source: Source,
  items: RawFetchedItem[],
  opts: { staged?: boolean } = {}
): { insertedItems: number; affectedClusterIds: string[] } {
  if (items.length === 0) {
    return { insertedItems: 0, affectedClusterIds: [] }
  }

  let insertedItems = 0
  const affectedClusters = new Set<string>()
  const now = new Date().toISOString()
  const stagedFlag = opts.staged ? 1 : 0

  // Load recent clusters with their participating source IDs for cross-source mirror dedup
  const cutoffIso = new Date(Date.now() - FUZZY_WINDOW_MS).toISOString()
  const recentClusterRows = appDb.db
    .prepare(
      `SELECT
        c.id,
        c.canonical_url,
        c.representative_title,
        c.published_at,
        GROUP_CONCAT(DISTINCT i.source_id) AS source_ids
       FROM clusters c
       LEFT JOIN items i ON i.cluster_id = c.id
       WHERE c.published_at >= ?
       GROUP BY c.id
       ORDER BY c.published_at DESC
       LIMIT ?`
    )
    .all(cutoffIso, RECENT_CLUSTER_SCAN_LIMIT) as Array<{
    id: string
    canonical_url: string
    representative_title: string
    published_at: string
    source_ids: string | null
  }>

  const recentClusters = recentClusterRows.map((row) => ({
    id: row.id,
    canonical_url: row.canonical_url,
    representative_title: row.representative_title,
    publishedMs: new Date(row.published_at).getTime(),
    sourceIds: new Set(
      String(row.source_ids ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    ),
  }))

  appDb.transaction(() => {
    const liveSource = appDb.db
      .prepare('SELECT id, topic_id FROM sources WHERE id = ?')
      .get(source.id) as { id: string; topic_id: string | null } | undefined
    if (!liveSource) {
      return
    }
    const liveTopicId = liveSource.topic_id ?? null

    for (const raw of items) {
      if (!raw.url || !raw.title) continue
      if (!/^https?:\/\//i.test(raw.url.trim())) continue
      const canonical = canonicalizeUrl(raw.url)
      if (!/^https?:\/\//i.test(canonical)) continue
      const rawPubMs = new Date(raw.publishedAt).getTime()

      // Check if exact (source_id, external_id) already ingested
      const existingItem = appDb.db
        .prepare(
          'SELECT id, cluster_id FROM items WHERE source_id = ? AND external_id = ?'
        )
        .get(source.id, raw.externalId) as
        | { id: string; cluster_id: string }
        | undefined

      if (existingItem) {
        appDb.db
          .prepare(
            `UPDATE items
             SET score_points = MAX(score_points, ?),
                 comment_count = MAX(comment_count, ?)
             WHERE id = ?`
          )
          .run(
            raw.scorePoints ?? 0,
            raw.commentCount ?? 0,
            existingItem.id
          )
        affectedClusters.add(existingItem.cluster_id)
        continue
      }

      // 1. Find existing cluster by canonical URL
      let targetCluster = appDb.db
        .prepare(
          'SELECT id, snippet, representative_title, author FROM clusters WHERE canonical_url = ?'
        )
        .get(canonical) as
        | {
            id: string
            snippet: string
            representative_title: string
            author: string | null
          }
        | undefined
      let matchedRecent: (typeof recentClusters)[number] | null = null

      // 2. Or fuzzy match against recent story titles from DIFFERENT sources only
      //    (never collapse recurring weekly series from the same source into one cluster)
      if (!targetCluster) {
        for (const cand of recentClusters) {
          if (cand.sourceIds.has(source.id)) continue
          if (
            Number.isFinite(rawPubMs) &&
            Number.isFinite(cand.publishedMs) &&
            Math.abs(rawPubMs - cand.publishedMs) > FUZZY_WINDOW_MS
          ) {
            continue
          }
          if (
            titleJaccardSimilarity(raw.title, cand.representative_title) >=
            TITLE_JACCARD_MERGE_THRESHOLD
          ) {
            targetCluster = appDb.db
              .prepare(
                'SELECT id, snippet, representative_title, author FROM clusters WHERE id = ?'
              )
              .get(cand.id) as
              | {
                  id: string
                  snippet: string
                  representative_title: string
                  author: string | null
                }
              | undefined
            matchedRecent = cand
            break
          }
        }
      }

      let clusterId: string
      if (!targetCluster) {
        clusterId = crypto.randomUUID()
        appDb.db
          .prepare(
            `INSERT INTO clusters (
              id, canonical_url, representative_title, author, snippet,
              primary_topic_id, staged, first_seen_at, published_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            clusterId,
            canonical,
            raw.title,
            raw.author ?? null,
            raw.snippet ?? '',
            liveTopicId,
            stagedFlag,
            now,
            raw.publishedAt
          )

        appDb.db
          .prepare(
            `INSERT INTO clusters_fts (cluster_id, title, snippet, author)
             VALUES (?, ?, ?, ?)`
          )
          .run(
            clusterId,
            raw.title,
            raw.snippet ?? '',
            raw.author ?? ''
          )

        recentClusters.unshift({
          id: clusterId,
          canonical_url: canonical,
          representative_title: raw.title,
          publishedMs: rawPubMs,
          sourceIds: new Set([source.id]),
        })
      } else {
        clusterId = targetCluster.id
        if (matchedRecent) {
          matchedRecent.sourceIds.add(source.id)
        } else {
          const hit = recentClusters.find((c) => c.id === clusterId)
          hit?.sourceIds.add(source.id)
        }
        // Enrich snippet if the earlier source (e.g. HN link post) had an empty or terse snippet
        const prevSnippetLen = targetCluster.snippet?.length ?? 0
        if (
          prevSnippetLen < SNIPPET_MIN_CHARS &&
          raw.snippet &&
          raw.snippet.length > prevSnippetLen
        ) {
          const preservedAuthor = targetCluster.author || raw.author || ''
          appDb.db
            .prepare(
              'UPDATE clusters SET snippet = ?, author = COALESCE(author, ?) WHERE id = ?'
            )
            .run(raw.snippet, raw.author ?? null, clusterId)
          appDb.db
            .prepare('DELETE FROM clusters_fts WHERE cluster_id = ?')
            .run(clusterId)
          appDb.db
            .prepare(
              `INSERT INTO clusters_fts (cluster_id, title, snippet, author)
               VALUES (?, ?, ?, ?)`
            )
            .run(
              clusterId,
              targetCluster.representative_title,
              raw.snippet,
              preservedAuthor
            )
        }
      }

      // Insert item linked to cluster
      appDb.db
        .prepare(
          `INSERT INTO items (
            id, cluster_id, source_id, external_id, url, canonical_url,
            title, author, snippet, published_at, comments_url,
            score_points, comment_count, raw_meta_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          crypto.randomUUID(),
          clusterId,
          source.id,
          raw.externalId,
          raw.url,
          canonical,
          raw.title,
          raw.author ?? null,
          raw.snippet ?? '',
          raw.publishedAt,
          raw.commentsUrl && /^https?:\/\//i.test(raw.commentsUrl.trim())
            ? raw.commentsUrl.trim()
            : null,
          raw.scorePoints ?? 0,
          raw.commentCount ?? 0,
          JSON.stringify(raw.rawMeta ?? {})
        )

      insertedItems += 1
      affectedClusters.add(clusterId)
    }

    // Recompute aggregate source_count, discussion_points, comment_count on touched clusters
    for (const cid of affectedClusters) {
      const agg = appDb.db
        .prepare(
          `SELECT
            COUNT(DISTINCT source_id) AS source_count,
            COALESCE(SUM(score_points), 0) AS total_points,
            COALESCE(SUM(comment_count), 0) AS total_comments
           FROM items
           WHERE cluster_id = ?`
        )
        .get(cid) as {
        source_count: number
        total_points: number
        total_comments: number
      }

      appDb.db
        .prepare(
          `UPDATE clusters
           SET source_count = ?, discussion_points = ?, comment_count = ?
           WHERE id = ?`
        )
        .run(agg.source_count, agg.total_points, agg.total_comments, cid)
    }
  })

  return {
    insertedItems,
    affectedClusterIds: Array.from(affectedClusters),
  }
}
