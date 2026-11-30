import { Readability } from '@mozilla/readability'
import { parseHTML } from 'linkedom'
import sanitizeHtml from 'sanitize-html'
import type {
  CleanArticleResponse,
  ClusterSourceBadge,
  DiscussionComment,
  StoryCluster,
} from '../../shared/types.ts'
import { cleanHttpFetch, stripHtmlToSnippet } from '../connectors/types.ts'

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
  cluster: StoryCluster
): Promise<CleanArticleResponse> {
  const [articlePart, discussions] = await Promise.all([
    extractArticleBody(cluster),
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

async function extractArticleBody(cluster: StoryCluster): Promise<{
  title: string
  byline: string | null
  siteName: string | null
  cleanHtml: string
  excerpt: string | null
  wordCount: number
  extractionFallback: boolean
}> {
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
      siteName: new URL(targetUrl).hostname,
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
        siteName: parsed?.siteName ?? new URL(targetUrl).hostname,
        cleanHtml: fallbackHtml,
        excerpt: cluster.snippet || null,
        wordCount: Math.max(wordCount, 20),
        extractionFallback: true,
      }
    }

    return {
      title: parsed.title || cluster.representativeTitle,
      byline: parsed.byline || cluster.author,
      siteName: parsed.siteName || new URL(targetUrl).hostname,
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
