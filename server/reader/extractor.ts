import { Readability } from '@mozilla/readability'
import { parseHTML } from 'linkedom'
import sanitizeHtml from 'sanitize-html'
import {
  READING_WPM,
  SNIPPET_MAX_CHARS,
  SNIPPET_MIN_CHARS,
} from '../../shared/constants.ts'
import type {
  CleanArticleResponse,
  ClusterSourceBadge,
  DiscussionComment,
  StoryCluster,
} from '../../shared/types.ts'
import { cleanHttpFetch, stripHtmlToSnippet } from '../connectors/types.ts'
import type { AppDatabase } from '../db/database.ts'

const ARXIV_META_ABSTRACT_MIN_CHARS = 80
const MIN_ARTICLE_WORD_COUNT = 45
const FALLBACK_MIN_WORD_COUNT = 20
const ARTICLE_FETCH_TIMEOUT_MS = 10000
const DEFAULT_BACKFILL_MAX_CLUSTERS = 8
const BACKFILL_FETCH_TIMEOUT_MS = 4000
const BACKFILL_HTML_MAX_CHARS = 90000
const BACKFILL_PARAGRAPH_MIN_CHARS = 60
const MAX_INLINE_DISCUSSIONS = 18
const DISCUSSION_FETCH_TIMEOUT_MS = 7000
const HN_MAX_COMMENTS = 8
const HN_MAX_REPLIES = 3
const LOBSTERS_MAX_COMMENTS = 8
const REDDIT_FETCH_LIMIT = 10
const REDDIT_FETCH_DEPTH = 2
const REDDIT_MAX_COMMENTS = 7

const ALLOWED_ARTICLE_TAGS = [
  'h1',
  'h2',
  'h3',
  'h4',
  'p',
  'ul',
  'ol',
  'li',
  'blockquote',
  'pre',
  'code',
  'em',
  'strong',
  'b',
  'i',
  'a',
  'img',
  'figure',
  'figcaption',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'hr',
  'br',
]

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function sanitizeCleanHtml(dirty: string): string {
  return sanitizeHtml(dirty, {
    allowedTags: ALLOWED_ARTICLE_TAGS,
    allowedAttributes: {
      a: ['href', 'title', 'target', 'rel'],
      img: ['src', 'alt', 'title', 'loading'],
      code: ['class'],
    },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowedSchemesByTag: {
      img: ['http', 'https'],
    },
    allowProtocolRelative: false,
    transformTags: {
      a: sanitizeHtml.simpleTransform('a', {
        target: '_blank',
        rel: 'noopener noreferrer',
      }),
      img: sanitizeHtml.simpleTransform('img', {
        loading: 'lazy',
      }),
    },
  })
}

function absolutizeDocumentUrls(doc: Document, baseUrl: string): void {
  for (const a of doc.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href')
    if (href && !href.startsWith('#') && !href.startsWith('javascript:')) {
      try {
        a.setAttribute('href', new URL(href, baseUrl).toString())
      } catch {
        // leave as-is
      }
    }
  }
  for (const img of doc.querySelectorAll('img[src]')) {
    const src = img.getAttribute('src')
    if (src && !src.startsWith('data:')) {
      try {
        img.setAttribute('src', new URL(src, baseUrl).toString())
      } catch {
        // leave as-is
      }
    }
  }
}

export async function extractCleanArticleAndDiscussions(
  cluster: StoryCluster,
  rawMetas: Array<Record<string, unknown>> = []
): Promise<CleanArticleResponse> {
  const [articlePart, discussions] = await Promise.all([
    extractArticleBody(cluster, rawMetas),
    fetchInlineDiscussions(cluster.sources),
  ])

  return {
    clusterId: cluster.id,
    url: cluster.canonicalUrl,
    title: articlePart.title || cluster.representativeTitle,
    byline: articlePart.byline ?? cluster.author,
    siteName: articlePart.siteName,
    cleanHtml: articlePart.cleanHtml,
    excerpt: articlePart.excerpt ?? (cluster.snippet || null),
    wordCount: articlePart.wordCount,
    readingTimeMinutes: Math.max(1, Math.round(articlePart.wordCount / READING_WPM)),
    extractedAt: new Date().toISOString(),
    extractionFallback: articlePart.extractionFallback,
    discussions,
  }
}

async function buildGenericArxivBody(
  cluster: StoryCluster,
  rawMetas: Array<Record<string, unknown>>
): Promise<{
  title: string
  byline: string | null
  siteName: string | null
  cleanHtml: string
  excerpt: string | null
  wordCount: number
  extractionFallback: boolean
} | null> {
  const arxivMatch = cluster.canonicalUrl.match(/arxiv\.org\/abs\/(\d{4}\.\d{4,5})/i)
  if (!arxivMatch) return null

  const arxivId = arxivMatch[1]
  const title = cluster.representativeTitle.replace(/^\[Paper\]\s*/i, '').trim()
  let abstract = ''
  let venueLabel: string | null = null

  for (const meta of rawMetas) {
    if (
      !abstract &&
      typeof meta.arxivAbstract === 'string' &&
      meta.arxivAbstract.length > ARXIV_META_ABSTRACT_MIN_CHARS
    ) {
      abstract = meta.arxivAbstract
    }
    if (!venueLabel && typeof meta.venue === 'string' && meta.venue.trim()) {
      venueLabel = meta.venue.trim()
    }
  }
  if (!abstract) abstract = cluster.snippet || ''

  const sections: string[] = []
  if (venueLabel) {
    sections.push(`<p><strong>Venue / Note:</strong> ${escapeHtml(venueLabel)}</p>`)
  }
  if (abstract) {
    sections.push(`<h3>Abstract</h3><p>${escapeHtml(abstract)}</p>`)
  }
  sections.push(
    `<h3>Full Document</h3><ul>` +
      `<li><a href="https://arxiv.org/pdf/${arxivId}.pdf">PDF (arXiv)</a></li>` +
      `<li><a href="https://arxiv.org/html/${arxivId}">HTML (arXiv)</a></li>` +
      `<li><a href="https://arxiv.org/abs/${arxivId}">Abstract Page</a></li>` +
      `</ul>`
  )

  const html = sanitizeCleanHtml(sections.join('\n'))
  const wordCount = Math.max(
    FALLBACK_MIN_WORD_COUNT,
    abstract.split(/\s+/).filter(Boolean).length
  )

  return {
    title,
    byline: cluster.author,
    siteName: 'arXiv',
    cleanHtml: html,
    excerpt: stripHtmlToSnippet(abstract, SNIPPET_MAX_CHARS) || null,
    wordCount,
    extractionFallback: false,
  }
}

async function extractArticleBody(
  cluster: StoryCluster,
  rawMetas: Array<Record<string, unknown>> = []
): Promise<{
  title: string
  byline: string | null
  siteName: string | null
  cleanHtml: string
  excerpt: string | null
  wordCount: number
  extractionFallback: boolean
}> {
  const arxivBody = await buildGenericArxivBody(cluster, rawMetas)
  if (arxivBody) return arxivBody

  const targetUrl = cluster.canonicalUrl
  const fallbackHtml = `<p>${sanitizeCleanHtml(
    cluster.summaryTakeaway ||
      cluster.snippet ||
      'Full inline text is unavailable for this URL. You can read the original page directly or browse community discussions below.'
  )}</p>`

  // Skip HTML readability scraping on pure HN/Reddit self-thread URLs if snippet exists
  if (
    targetUrl.includes('news.ycombinator.com/item') ||
    targetUrl.includes('bsky.app/profile/')
  ) {
    const words = (cluster.snippet || '').split(/\s+/).filter(Boolean).length
    return {
      title: cluster.representativeTitle,
      byline: cluster.author,
      siteName: safeHostname(targetUrl),
      cleanHtml: fallbackHtml,
      excerpt: cluster.snippet || null,
      wordCount: words,
      extractionFallback: true,
    }
  }

  try {
    const res = await cleanHttpFetch(targetUrl, {
      accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
      timeoutMs: ARTICLE_FETCH_TIMEOUT_MS,
    })
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
    if (!res.ok || (!contentType.includes('html') && !contentType.includes('xml'))) {
      throw new Error(`Non-HTML or status ${res.status}`)
    }

    const rawHtml = await res.text()
    const { document } = parseHTML(rawHtml)
    absolutizeDocumentUrls(document, res.url || targetUrl)

    const reader = new Readability(document as unknown as globalThis.Document)
    const parsed = reader.parse()

    const textContent = (parsed?.textContent ?? '').trim()
    const wordCount = textContent.split(/\s+/).filter(Boolean).length

    if (!parsed || !parsed.content || wordCount < MIN_ARTICLE_WORD_COUNT) {
      return {
        title: cluster.representativeTitle,
        byline: cluster.author,
        siteName: parsed?.siteName ?? safeHostname(targetUrl),
        cleanHtml: fallbackHtml,
        excerpt: cluster.snippet || null,
        wordCount: Math.max(wordCount, FALLBACK_MIN_WORD_COUNT),
        extractionFallback: true,
      }
    }

    return {
      title: parsed.title || cluster.representativeTitle,
      byline: parsed.byline || cluster.author,
      siteName: parsed.siteName || safeHostname(targetUrl),
      cleanHtml: sanitizeCleanHtml(parsed.content),
      excerpt: parsed.excerpt
        ? stripHtmlToSnippet(parsed.excerpt, SNIPPET_MAX_CHARS)
        : null,
      wordCount,
      extractionFallback: false,
    }
  } catch {
    return {
      title: cluster.representativeTitle,
      byline: cluster.author,
      siteName: safeHostname(targetUrl),
      cleanHtml: fallbackHtml,
      excerpt: cluster.snippet || null,
      wordCount: (cluster.snippet || '').split(/\s+/).filter(Boolean).length,
      extractionFallback: true,
    }
  }
}

/**
 * Lightweight post-sync enrichment for top ungated clusters with blank/terse snippets
 * (especially HN link posts), extracting clean meta description or lead paragraph.
 */
export async function backfillMissingSnippets(
  appDb: AppDatabase,
  maxClusters = DEFAULT_BACKFILL_MAX_CLUSTERS
): Promise<number> {
  const candidates = appDb.db
    .prepare(
      `SELECT id, canonical_url, representative_title, author
       FROM clusters
       WHERE is_gated = 0
         AND feedback >= 0
         AND length(trim(coalesce(snippet, ''))) < ?
         AND coalesce(summary_takeaway, '') = ''
       ORDER BY final_score DESC
       LIMIT ?`
    )
    .all(SNIPPET_MIN_CHARS, maxClusters) as Array<{
    id: string
    canonical_url: string
    representative_title: string
    author: string | null
  }>

  if (candidates.length === 0) return 0

  const resolved: Array<{
    id: string
    title: string
    author: string
    snippet: string
  }> = []

  await Promise.all(
    candidates.map(async (c) => {
      const url = c.canonical_url
      if (
        !url.startsWith('http') ||
        url.includes('news.ycombinator.com/item') ||
        /\.pdf($|\?)/i.test(url)
      ) {
        return
      }
      try {
        const res = await cleanHttpFetch(url, {
          accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
          timeoutMs: BACKFILL_FETCH_TIMEOUT_MS,
        })
        if (!res.ok) return
        const ct = (res.headers.get('content-type') ?? '').toLowerCase()
        if (!ct.includes('html')) return
        const html = (await res.text()).slice(0, BACKFILL_HTML_MAX_CHARS)
        const { document } = parseHTML(html)
        const metaDesc =
          document
            .querySelector('meta[property="og:description"]')
            ?.getAttribute('content') ||
          document
            .querySelector('meta[name="description"]')
            ?.getAttribute('content') ||
          document
            .querySelector('meta[name="twitter:description"]')
            ?.getAttribute('content') ||
          ''
        let snippet = stripHtmlToSnippet(metaDesc, SNIPPET_MAX_CHARS)
        if (snippet.length < SNIPPET_MIN_CHARS) {
          for (const p of Array.from(document.querySelectorAll('article p, main p, p'))) {
            const text = stripHtmlToSnippet(
              p.textContent ?? '',
              SNIPPET_MAX_CHARS
            )
            if (
              text.length >= BACKFILL_PARAGRAPH_MIN_CHARS &&
              !/^(?:cookie|subscribe|sign in|log in|javascript|we use cookies)/i.test(
                text
              )
            ) {
              snippet = text
              break
            }
          }
        }
        if (snippet.length >= SNIPPET_MIN_CHARS) {
          resolved.push({
            id: c.id,
            title: c.representative_title,
            author: c.author ?? '',
            snippet,
          })
        }
      } catch {
        // non-fatal per-URL failure
      }
    })
  )

  if (resolved.length === 0) return 0

  appDb.transaction(() => {
    const upd = appDb.db.prepare('UPDATE clusters SET snippet = ? WHERE id = ?')
    const delFts = appDb.db.prepare('DELETE FROM clusters_fts WHERE cluster_id = ?')
    const insFts = appDb.db.prepare(
      'INSERT INTO clusters_fts (cluster_id, title, snippet, author) VALUES (?, ?, ?, ?)'
    )
    for (const r of resolved) {
      upd.run(r.snippet, r.id)
      delFts.run(r.id)
      insFts.run(r.id, r.title, r.snippet, r.author)
    }
  })

  return resolved.length
}

async function fetchInlineDiscussions(
  badges: ClusterSourceBadge[]
): Promise<DiscussionComment[]> {
  const tasks: Promise<DiscussionComment[]>[] = []
  const seenUrls = new Set<string>()

  for (const b of badges) {
    const cUrl = b.commentsUrl
    if (!cUrl || seenUrls.has(cUrl)) continue
    seenUrls.add(cUrl)

    if (cUrl.includes('news.ycombinator.com/item')) {
      tasks.push(fetchHnComments(cUrl))
    } else if (cUrl.includes('lobste.rs/s/')) {
      tasks.push(fetchLobstersComments(cUrl))
    } else if (cUrl.includes('reddit.com/r/') && cUrl.includes('/comments/')) {
      tasks.push(fetchRedditComments(cUrl, b.sourceName))
    }
  }

  const groups = await Promise.all(tasks)
  return groups.flat().slice(0, MAX_INLINE_DISCUSSIONS)
}

async function fetchHnComments(commentsUrl: string): Promise<DiscussionComment[]> {
  try {
    const idMatch = commentsUrl.match(/id=(\d+)/)
    if (!idMatch) return []
    const res = await cleanHttpFetch(
      `https://hn.algolia.com/api/v1/items/${idMatch[1]}`,
      { accept: 'application/json', timeoutMs: DISCUSSION_FETCH_TIMEOUT_MS }
    )
    if (!res.ok) return []
    const data = (await res.json()) as {
      children?: Array<Record<string, unknown>>
    }

    const mapNode = (
      node: Record<string, unknown>,
      depth: number
    ): DiscussionComment | null => {
      const text = String(node.text ?? '').trim()
      const author = String(node.author ?? '')
      if (!text || !author) return null
      const children = Array.isArray(node.children)
        ? (node.children as Array<Record<string, unknown>>)
        : []

      return {
        id: `hn-c-${String(node.id)}`,
        author,
        bodyHtml: sanitizeCleanHtml(text),
        createdAt: node.created_at ? String(node.created_at) : undefined,
        sourceType: 'hackernews',
        sourceLabel: 'Hacker News',
        permalink: `https://news.ycombinator.com/item?id=${String(node.id)}`,
        replies:
          depth < 1
            ? children
                .slice(0, HN_MAX_REPLIES)
                .map((c) => mapNode(c, depth + 1))
                .filter((x): x is DiscussionComment => Boolean(x))
            : [],
      }
    }

    return (data.children ?? [])
      .slice(0, HN_MAX_COMMENTS)
      .map((c) => mapNode(c, 0))
      .filter((x): x is DiscussionComment => Boolean(x))
  } catch {
    return []
  }
}

async function fetchLobstersComments(
  commentsUrl: string
): Promise<DiscussionComment[]> {
  try {
    const jsonUrl = commentsUrl.endsWith('.json')
      ? commentsUrl
      : `${commentsUrl.replace(/\/+$/, '')}.json`
    const res = await cleanHttpFetch(jsonUrl, {
      accept: 'application/json',
      timeoutMs: DISCUSSION_FETCH_TIMEOUT_MS,
    })
    if (!res.ok) return []
    const data = (await res.json()) as {
      comments?: Array<Record<string, unknown>>
    }

    return (data.comments ?? [])
      .filter((c) => Number(c.indent_level ?? 1) <= 1 && c.comment)
      .slice(0, LOBSTERS_MAX_COMMENTS)
      .map((c) => ({
        id: `lob-c-${String(c.short_id ?? Math.random())}`,
        author: String(c.commenting_user ?? 'user'),
        bodyHtml: sanitizeCleanHtml(String(c.comment ?? '')),
        score: Number(c.score ?? 0),
        createdAt: c.created_at ? String(c.created_at) : undefined,
        sourceType: 'lobsters' as const,
        sourceLabel: 'Lobsters',
        permalink: c.url ? String(c.url) : commentsUrl,
        replies: [],
      }))
  } catch {
    return []
  }
}

async function fetchRedditComments(
  commentsUrl: string,
  sourceLabel: string
): Promise<DiscussionComment[]> {
  try {
    const cleanBase = commentsUrl.split('?')[0].replace(/\/+$/, '')
    const res = await cleanHttpFetch(
      `${cleanBase}.json?limit=${REDDIT_FETCH_LIMIT}&depth=${REDDIT_FETCH_DEPTH}&raw_json=1`,
      {
        accept: 'application/json',
        timeoutMs: DISCUSSION_FETCH_TIMEOUT_MS,
      }
    )
    if (!res.ok) return []
    const arr = (await res.json()) as Array<{
      data?: { children?: Array<{ kind?: string; data?: Record<string, unknown> }> }
    }>
    const commentListing = arr[1]?.data?.children ?? []

    const results: DiscussionComment[] = []
    for (const entry of commentListing.slice(0, REDDIT_MAX_COMMENTS)) {
      if (entry.kind !== 't1' || !entry.data) continue
      const d = entry.data
      const body = String(d.body ?? '').trim()
      const author = String(d.author ?? '')
      if (!body || body === '[deleted]' || body === '[removed]' || !author) {
        continue
      }

      results.push({
        id: `red-c-${String(d.id)}`,
        author: `u/${author}`,
        bodyHtml: `<p>${sanitizeCleanHtml(body).replace(/\n\n+/g, '</p><p>')}</p>`,
        score: Number(d.score ?? 0),
        sourceType: 'reddit',
        sourceLabel,
        permalink: d.permalink
          ? `https://www.reddit.com${String(d.permalink)}`
          : commentsUrl,
        replies: [],
      })
    }
    return results
  } catch {
    return []
  }
}

function safeHostname(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return null
  }
}
