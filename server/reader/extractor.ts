import { Readability } from '@mozilla/readability'
import { parseHTML } from 'linkedom'
import sanitizeHtml from 'sanitize-html'
import type {
  CleanArticleResponse,
  ClusterSourceBadge,
  DiscussionComment,
  StoryCluster,
} from '../../shared/types.ts'
import { fetchArxivMetadataBatch } from '../connectors/curatorPapers.ts'
import { cleanHttpFetch, stripHtmlToSnippet } from '../connectors/types.ts'
import type { AppDatabase } from '../db/database.ts'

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
    readingTimeMinutes: Math.max(1, Math.round(articlePart.wordCount / 220)),
    extractedAt: new Date().toISOString(),
    extractionFallback: articlePart.extractionFallback,
    discussions,
  }
}

interface CuratorNoteInfo {
  curatorName: string
  excerpt: string
  issueTitle: string | null
  issueUrl: string | null
}

function collectCuratorNotes(
  rawMetas: Array<Record<string, unknown>>
): CuratorNoteInfo[] {
  const byName = new Map<string, CuratorNoteInfo>()
  for (const meta of rawMetas) {
    if (meta.curatorCited !== true) continue
    const curatorName =
      typeof meta.curatorName === 'string' && meta.curatorName.trim()
        ? meta.curatorName.trim()
        : typeof meta.editorialSource === 'string' && meta.editorialSource.trim()
        ? meta.editorialSource.trim()
        : ''
    const excerpt =
      typeof meta.curatorExcerpt === 'string' ? meta.curatorExcerpt.trim() : ''
    if (!curatorName) continue
    const prev = byName.get(curatorName)
    if (!prev || excerpt.length > prev.excerpt.length) {
      byName.set(curatorName, {
        curatorName,
        excerpt,
        issueTitle:
          typeof meta.curatorIssueTitle === 'string'
            ? meta.curatorIssueTitle.trim()
            : null,
        issueUrl:
          typeof meta.curatorIssueUrl === 'string'
            ? meta.curatorIssueUrl.trim()
            : null,
      })
    }
  }
  return Array.from(byName.values())
}

async function buildStructuredPaperBody(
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
  const url = cluster.canonicalUrl
  const arxivMatch = url.match(/arxiv\.org\/abs\/(\d{4}\.\d{4,5})/i)
  const openReviewMatch = url.match(/openreview\.net\/forum\?id=([A-Za-z0-9_-]+)/i)
  if (!arxivMatch && !openReviewMatch) return null

  const curatorNotes = collectCuratorNotes(rawMetas)
  let title = cluster.representativeTitle.replace(/^\[Paper\]\s*/i, '').trim()
  let byline = cluster.author
  let abstract = ''
  let venueLabel: string | null = null
  const links: Array<{ label: string; href: string }> = []

  for (const meta of rawMetas) {
    if (!abstract && typeof meta.arxivAbstract === 'string' && meta.arxivAbstract.length > 80) {
      abstract = meta.arxivAbstract
    }
    if (!abstract && typeof meta.openreviewAbstract === 'string' && meta.openreviewAbstract.length > 80) {
      abstract = meta.openreviewAbstract
    }
    if (!venueLabel && typeof meta.venue === 'string' && meta.venue.trim()) {
      venueLabel = meta.venue.trim()
    }
  }

  if (arxivMatch) {
    const arxivId = arxivMatch[1]
    if (!abstract || abstract.length < 160) {
      const batch = await fetchArxivMetadataBatch([arxivId])
      const meta = batch.get(arxivId)
      if (meta) {
        title = meta.title || title
        byline = meta.authors || byline
        abstract = meta.abstract || abstract
        venueLabel = venueLabel || meta.venue
      }
    }
    links.push(
      { label: 'Read PDF on ArXiv', href: `https://arxiv.org/pdf/${arxivId}.pdf` },
      { label: 'Full HTML Paper (arXiv)', href: `https://arxiv.org/html/${arxivId}` },
      { label: 'Full HTML Paper (ar5iv)', href: `https://ar5iv.labs.arxiv.org/html/${arxivId}` },
      { label: 'ArXiv Abstract Page', href: `https://arxiv.org/abs/${arxivId}` }
    )
  } else if (openReviewMatch) {
    const forumId = openReviewMatch[1]
    if (!abstract || abstract.length < 160) {
      try {
        const res = await cleanHttpFetch(
          `https://api2.openreview.net/notes?id=${encodeURIComponent(forumId)}`,
          { accept: 'application/json', timeoutMs: 8000 }
        )
        if (res.ok) {
          const payload = (await res.json()) as {
            notes?: Array<{ content?: Record<string, { value?: unknown } | unknown> }>
          }
          const content = payload.notes?.[0]?.content
          const readVal = (k: string) => {
            const v = content?.[k]
            if (v && typeof v === 'object' && 'value' in (v as Record<string, unknown>)) {
              return (v as Record<string, unknown>).value
            }
            return v
          }
          const absVal = String(readVal('abstract') ?? '').trim()
          const tldrVal = String(readVal('TLDR') ?? '').trim()
          if (absVal.length > abstract.length) abstract = absVal
          else if (!abstract && tldrVal) abstract = tldrVal
          const vVal = String(readVal('venue') ?? '').trim()
          if (!venueLabel && vVal) venueLabel = vVal
          const aVal = readVal('authors')
          if (!byline && Array.isArray(aVal)) {
            byline = aVal.slice(0, 5).map(String).join(', ')
          }
        }
      } catch {
        // fall back to existing snippet
      }
    }
    links.push(
      { label: 'Read PDF on OpenReview', href: `https://openreview.net/pdf?id=${forumId}` },
      { label: 'Reviews & Discussion on OpenReview', href: `https://openreview.net/forum?id=${forumId}` }
    )
  }

  if (!abstract) {
    abstract = cluster.snippet || ''
  }

  const sections: string[] = []
  if (curatorNotes.length > 0) {
    for (const note of curatorNotes) {
      const issueLink = note.issueUrl
        ? ` — <a href="${escapeHtml(note.issueUrl)}">${escapeHtml(
            note.issueTitle || 'Read full curator issue'
          )}</a>`
        : ''
      const bodyText = note.excerpt
        ? `<p>${escapeHtml(note.excerpt)}</p>`
        : '<p>Highlighted in this curator’s curated research selection.</p>'
      sections.push(
        `<blockquote><p><strong>Curator Breakdown · ${escapeHtml(
          note.curatorName
        )}</strong>${issueLink}</p>${bodyText}</blockquote>`
      )
    }
  }

  if (venueLabel) {
    sections.push(`<p><strong>Venue / Status:</strong> ${escapeHtml(venueLabel)}</p>`)
  }

  if (abstract) {
    sections.push(`<h3>Abstract</h3><p>${escapeHtml(abstract)}</p>`)
  }

  if (links.length > 0) {
    const linkItems = links
      .map(
        (l) => `<li><a href="${escapeHtml(l.href)}">${escapeHtml(l.label)}</a></li>`
      )
      .join('')
    sections.push(`<h3>Read Full Paper</h3><ul>${linkItems}</ul>`)
  }

  const html = sanitizeCleanHtml(sections.join('\n'))
  const plainText = [
    ...curatorNotes.map((n) => n.excerpt),
    abstract,
  ]
    .join(' ')
    .trim()
  const wordCount = Math.max(20, plainText.split(/\s+/).filter(Boolean).length)

  return {
    title,
    byline,
    siteName: arxivMatch ? 'arXiv' : 'OpenReview',
    cleanHtml: html,
    excerpt: curatorNotes[0]?.excerpt || abstract.slice(0, 320) || null,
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
  // Structured paper dossier for ArXiv / OpenReview (prevents broken Readability scraping of abstract stubs/JS shells)
  const paperBody = await buildStructuredPaperBody(cluster, rawMetas)
  if (paperBody) return paperBody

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
      timeoutMs: 10000,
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

    if (!parsed || !parsed.content || wordCount < 45) {
      return {
        title: cluster.representativeTitle,
        byline: cluster.author,
        siteName: parsed?.siteName ?? safeHostname(targetUrl),
        cleanHtml: fallbackHtml,
        excerpt: cluster.snippet || null,
        wordCount: Math.max(wordCount, 20),
        extractionFallback: true,
      }
    }

    return {
      title: parsed.title || cluster.representativeTitle,
      byline: parsed.byline || cluster.author,
      siteName: parsed.siteName || safeHostname(targetUrl),
      cleanHtml: sanitizeCleanHtml(parsed.content),
      excerpt: parsed.excerpt ? stripHtmlToSnippet(parsed.excerpt, 280) : null,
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
  maxClusters = 8
): Promise<number> {
  const candidates = appDb.db
    .prepare(
      `SELECT id, canonical_url, representative_title, author
       FROM clusters
       WHERE is_gated = 0
         AND feedback >= 0
         AND length(trim(coalesce(snippet, ''))) < 25
         AND coalesce(summary_takeaway, '') = ''
       ORDER BY final_score DESC
       LIMIT ?`
    )
    .all(maxClusters) as Array<{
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
          timeoutMs: 4000,
        })
        if (!res.ok) return
        const ct = (res.headers.get('content-type') ?? '').toLowerCase()
        if (!ct.includes('html')) return
        const html = (await res.text()).slice(0, 90000)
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
        let snippet = stripHtmlToSnippet(metaDesc, 340)
        if (snippet.length < 45) {
          for (const p of Array.from(document.querySelectorAll('article p, main p, p'))) {
            const text = stripHtmlToSnippet(p.textContent ?? '', 340)
            if (
              text.length >= 60 &&
              !/^(?:cookie|subscribe|sign in|log in|javascript|we use cookies)/i.test(
                text
              )
            ) {
              snippet = text
              break
            }
          }
        }
        if (snippet.length >= 35) {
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
  return groups.flat().slice(0, 18)
}

async function fetchHnComments(commentsUrl: string): Promise<DiscussionComment[]> {
  try {
    const idMatch = commentsUrl.match(/id=(\d+)/)
    if (!idMatch) return []
    const res = await cleanHttpFetch(
      `https://hn.algolia.com/api/v1/items/${idMatch[1]}`,
      { accept: 'application/json', timeoutMs: 7000 }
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
                .slice(0, 3)
                .map((c) => mapNode(c, depth + 1))
                .filter((x): x is DiscussionComment => Boolean(x))
            : [],
      }
    }

    return (data.children ?? [])
      .slice(0, 8)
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
      timeoutMs: 7000,
    })
    if (!res.ok) return []
    const data = (await res.json()) as {
      comments?: Array<Record<string, unknown>>
    }

    return (data.comments ?? [])
      .filter((c) => Number(c.indent_level ?? 1) <= 1 && c.comment)
      .slice(0, 8)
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
    const res = await cleanHttpFetch(`${cleanBase}.json?limit=10&depth=2&raw_json=1`, {
      accept: 'application/json',
      timeoutMs: 7000,
    })
    if (!res.ok) return []
    const arr = (await res.json()) as Array<{
      data?: { children?: Array<{ kind?: string; data?: Record<string, unknown> }> }
    }>
    const commentListing = arr[1]?.data?.children ?? []

    const results: DiscussionComment[] = []
    for (const entry of commentListing.slice(0, 7)) {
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
