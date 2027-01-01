import { XMLParser } from 'fast-xml-parser'
import { parseHTML } from 'linkedom'
import {
  MAX_CURATED_AGE_DAYS,
  MAX_FEED_AGE_DAYS,
  MS_PER_DAY,
  SNIPPET_MAX_CHARS,
  SNIPPET_MIN_CHARS,
  TITLE_MAX_CHARS,
} from '../../shared/constants.ts'
import type { DiscoveredFeedCandidate, Source } from '../../shared/types.ts'
import {
  cleanHttpFetch,
  type FetchSourceResponse,
  type RawFetchedItem,
  safeIsoDate,
  stripHtmlToSnippet,
} from './types.ts'

const MAX_ITEMS_PER_FEED = 40
const FEED_TITLE_MAX_CHARS = 140
const LEAD_PARAGRAPH_MAX_COUNT = 2
const LOW_CADENCE_FALLBACK_ITEMS = 4
const MAX_RSS_RECENT_MS = MAX_FEED_AGE_DAYS * MS_PER_DAY
const MAX_RSS_FALLBACK_MS = MAX_CURATED_AGE_DAYS * MS_PER_DAY
const SUBSTACK_FEED_TIMEOUT_MS = 8000
const DISCOVER_PAGE_TIMEOUT_MS = 10000
const DISCOVER_PROBE_TIMEOUT_MS = 7000
const DISCOVER_MAX_PROBES = 6
const TEASER_MAX_CHARS = Math.floor(SNIPPET_MAX_CHARS / 3)

const LEAD_BOILERPLATE_RE =
  /^(?:message from the editor|subscribe|sign up|get started|share this|sponsored|advertisement|upgrade to paid|support us|follow us|join our|read more at|check out our|view in browser|read in browser|view online|forward to a friend|unsubscribe|thanks for reading|estimated reading time)/i

function extractRichLeadFromHtml(
  html: string,
  title: string,
  maxLen = SNIPPET_MAX_CHARS
): string {
  if (!html || html.length < SNIPPET_MIN_CHARS) return ''
  try {
    const { document } = parseHTML(`<div>${html}</div>`)
    const paragraphs = Array.from(document.querySelectorAll('p, li'))
      .map((el) => stripHtmlToSnippet(el.textContent ?? '', maxLen))
      .filter((t) => {
        if (t.length < SNIPPET_MIN_CHARS) return false
        if (LEAD_BOILERPLATE_RE.test(t)) return false
        if (t.toLowerCase() === title.toLowerCase()) return false
        return true
      })

    if (paragraphs.length === 0) return ''
    const lead = paragraphs.slice(0, LEAD_PARAGRAPH_MAX_COUNT).join(' ')
    return lead.length <= maxLen
      ? lead
      : `${lead.slice(0, maxLen - 1).trimEnd()}…`
  } catch {
    return ''
  }
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  trimValues: true,
  parseTagValue: false,
})

function asArray<T>(val: T | T[] | undefined | null): T[] {
  if (val === undefined || val === null) return []
  return Array.isArray(val) ? val : [val]
}

function readText(val: unknown): string {
  if (val === null || val === undefined) return ''
  if (typeof val === 'string' || typeof val === 'number') return String(val)
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>
    if ('#text' in obj) return String(obj['#text'] ?? '')
    if ('__cdata' in obj) return String(obj['__cdata'] ?? '')
  }
  return ''
}

function resolveUrlMaybe(href: string, baseUrl: string): string {
  const trimmed = href.trim()
  if (!trimmed) return ''
  try {
    const resolved = new URL(trimmed, baseUrl)
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      return ''
    }
    return resolved.toString()
  } catch {
    return ''
  }
}

export function parseFeedPayload(
  body: string,
  feedUrl: string
): {
  feedTitle?: string
  siteUrl?: string
  items: RawFetchedItem[]
} {
  const trimmed = body.trim()

  const pickBestSnippet = (
    rawSummary: string,
    fullHtml: string,
    title: string
  ): string => {
    const cleanSummary = stripHtmlToSnippet(rawSummary)
    const normTitle = title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    const normSum = cleanSummary.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    const repeatsTitle =
      normTitle.length > 0 &&
      (normSum === normTitle ||
        (normSum.includes(normTitle) &&
          normSum.length - normTitle.length < SNIPPET_MIN_CHARS))
    const looksLikeTitleOrTeaser =
      cleanSummary.length < TEASER_MAX_CHARS || repeatsTitle
    if (looksLikeTitleOrTeaser && fullHtml.length > cleanSummary.length) {
      const richLead = extractRichLeadFromHtml(fullHtml, title)
      if (richLead.length > cleanSummary.length) {
        return richLead
      }
    }
    return cleanSummary
  }

  // 1. Check JSON Feed 1.0 / 1.1
  if (trimmed.startsWith('{')) {
    let json: Record<string, unknown> | null = null
    try {
      json = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      json = null
    }
    if (
      json &&
      (String(json.version ?? '').includes('jsonfeed.org') ||
        Array.isArray(json.items))
    ) {
      const rawItems = asArray(json.items as Record<string, unknown>[])
      const items: RawFetchedItem[] = []
      for (const entry of rawItems.slice(0, MAX_ITEMS_PER_FEED)) {
        const url = resolveUrlMaybe(
          String(entry.url ?? entry.external_url ?? ''),
          feedUrl
        )
        const title = stripHtmlToSnippet(
          entry.title ?? entry.summary ?? entry.content_text ?? '',
          TITLE_MAX_CHARS
        )
        if (!url || !title) continue
        const authorObj =
          asArray(entry.authors as Record<string, unknown>[])[0] ??
          (entry.author as Record<string, unknown> | undefined)
        const externalId = String(entry.id ?? url)
        const contentHtml = String(entry.content_html ?? '')

        items.push({
          externalId,
          url,
          title,
          author: authorObj?.name ? String(authorObj.name) : null,
          snippet: pickBestSnippet(
            String(entry.summary ?? entry.content_text ?? contentHtml),
            contentHtml,
            title
          ),
          publishedAt: safeIsoDate(entry.date_published ?? entry.date_modified),
        })
      }
      return {
        feedTitle: json.title ? String(json.title) : undefined,
        siteUrl: json.home_page_url ? String(json.home_page_url) : feedUrl,
        items,
      }
    }
  }

  // 2. Parse XML (RSS 2.0, RSS 1.0/RDF, Atom 1.0)
  const parsed = xmlParser.parse(trimmed) as Record<string, unknown>

  // Atom 1.0
  if (parsed.feed && typeof parsed.feed === 'object') {
    const feed = parsed.feed as Record<string, unknown>
    const feedTitle = stripHtmlToSnippet(readText(feed.title), FEED_TITLE_MAX_CHARS)
    const feedLinks = asArray(feed.link as Record<string, unknown>[])
    const altSite =
      feedLinks.find(
        (l) => !l['@_rel'] || l['@_rel'] === 'alternate'
      )?.['@_href'] ?? feedUrl

    const entries = asArray(feed.entry as Record<string, unknown>[])
    const items: RawFetchedItem[] = []

    for (const entry of entries.slice(0, MAX_ITEMS_PER_FEED)) {
      const links = asArray(entry.link as (Record<string, unknown> | string)[])
      let href = ''
      for (const l of links) {
        if (typeof l === 'string') {
          href = l
          break
        }
        const rel = String(l['@_rel'] ?? 'alternate')
        if (rel === 'alternate' && l['@_href']) {
          href = String(l['@_href'])
          break
        }
        if (!href && l['@_href']) {
          href = String(l['@_href'])
        }
      }
      const url = resolveUrlMaybe(href || readText(entry.id), feedUrl)
      const title = stripHtmlToSnippet(readText(entry.title), TITLE_MAX_CHARS)
      if (!url || !title) continue

      const externalId = readText(entry.id) || url
      const authorNode = asArray(entry.author as Record<string, unknown>[])[0]
      const author = authorNode ? readText(authorNode.name) : readText(entry['dc:creator'])
      const fullContent = readText(entry.content)
      const summaryRaw =
        readText(entry.summary) ||
        fullContent ||
        readText(entry['media:group'] && (entry['media:group'] as Record<string, unknown>)['media:description'])

      items.push({
        externalId,
        url,
        title,
        author: author || null,
        snippet: pickBestSnippet(summaryRaw, fullContent, title),
        publishedAt: safeIsoDate(
          readText(entry.published) || readText(entry.updated)
        ),
      })
    }

    return {
      feedTitle: feedTitle || undefined,
      siteUrl: resolveUrlMaybe(String(altSite), feedUrl),
      items,
    }
  }

  // RSS 2.0 or RDF 1.0
  const rssRoot = (parsed.rss ?? parsed['rdf:RDF'] ?? parsed.RDF) as
    | Record<string, unknown>
    | undefined

  if (rssRoot) {
    const channel = (asArray(rssRoot.channel)[0] ?? rssRoot) as Record<
      string,
      unknown
    >
    const feedTitle = stripHtmlToSnippet(
      readText(channel.title),
      FEED_TITLE_MAX_CHARS
    )
    const siteLink = readText(channel.link) || feedUrl
    const rawItems = asArray(
      (channel.item ?? rssRoot.item) as Record<string, unknown>[]
    )
    const items: RawFetchedItem[] = []

    for (const item of rawItems.slice(0, MAX_ITEMS_PER_FEED)) {
      let linkText = ''
      for (const linkNode of asArray(item.link)) {
        const candidate =
          readText(linkNode) ||
          (typeof linkNode === 'object' && linkNode !== null
            ? String((linkNode as Record<string, unknown>)['@_href'] ?? '')
            : '')
        if (candidate) {
          linkText = candidate
          break
        }
      }
      if (!linkText) {
        linkText = readText(item.guid)
      }
      const url = resolveUrlMaybe(linkText, feedUrl)
      const title = stripHtmlToSnippet(readText(item.title), TITLE_MAX_CHARS)
      if (!url || !title) continue

      const externalId = readText(item.guid) || url
      const commentsUrl = readText(item.comments) || null
      const author =
        readText(item['dc:creator']) || readText(item.author) || null
      const encodedHtml = readText(item['content:encoded'])
      const desc = readText(item.description) || encodedHtml

      items.push({
        externalId,
        url,
        title,
        author,
        snippet: pickBestSnippet(desc, encodedHtml, title),
        publishedAt: safeIsoDate(
          readText(item.pubDate) ||
            readText(item['dc:date']) ||
            readText(item.published)
        ),
        commentsUrl: commentsUrl ? resolveUrlMaybe(commentsUrl, feedUrl) : null,
      })
    }

    return {
      feedTitle: feedTitle || undefined,
      siteUrl: resolveUrlMaybe(siteLink, feedUrl),
      items,
    }
  }

  throw new Error('Unrecognized RSS/Atom/JSON feed structure')
}

const BOILERPLATE_FEED_STUB_RE =
  /^(?:issue information|cover image|front cover|back cover|inside (?:front |back )?cover|table of contents|editorial board|masthead|list of reviewers|acknowledgment of reviewers|index to volume\b.*|author index|subject index|erratum|corrigendum|welcome,\s+[A-Z][\w'-]+(?:\s+[A-Z][\w'-]+){0,3}!?|congratulations,\s+[A-Z][\w'-]+(?:\s+[A-Z][\w'-]+){0,3}!?)$/i

function isBoilerplateFeedStub(title: string): boolean {
  return BOILERPLATE_FEED_STUB_RE.test(title.trim())
}

export async function fetchRssSource(
  source: Source
): Promise<FetchSourceResponse> {
  const res = await cleanHttpFetch(source.urlOrQuery, {
    etag: source.etag,
    lastModified: source.lastModified,
  })

  if (res.status === 304) {
    return { notModified: true, items: [] }
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${source.urlOrQuery}`)
  }

  const text = await res.text()
  const parsed = parseFeedPayload(text, source.urlOrQuery)
  const substantiveItems = parsed.items.filter(
    (it) => !isBoilerplateFeedStub(it.title)
  )

  // Drop stale multi-year archive entries that many blogs keep in their Atom/RSS XML
  const nowMs = Date.now()
  const recentItems = substantiveItems.filter((it) => {
    const t = new Date(it.publishedAt).getTime()
    return Number.isNaN(t) || nowMs - t <= MAX_RSS_RECENT_MS
  })

  let filteredItems = recentItems
  if (filteredItems.length === 0) {
    // Low-cadence independent blogs: keep a few substantive posts within the fallback window
    filteredItems = substantiveItems
      .filter((it) => {
        const t = new Date(it.publishedAt).getTime()
        return !Number.isNaN(t) && nowMs - t <= MAX_RSS_FALLBACK_MS
      })
      .sort(
        (a, b) =>
          new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime()
      )
      .slice(0, LOW_CADENCE_FALLBACK_ITEMS)
  }

  return {
    etag: res.headers.get('etag'),
    lastModified: res.headers.get('last-modified'),
    items: filteredItems,
  }
}

export async function discoverFeedsFromUrl(
  rawInput: string
): Promise<DiscoveredFeedCandidate[]> {
  const input = rawInput.trim()
  if (!input) return []

  // Handle r/subreddit shorthand
  if (/^\/?r\/[a-zA-Z0-9_]+\/?$/.test(input)) {
    const sub = input.replace(/^\/+|\/+$/g, '')
    return [
      {
        name: sub,
        connectorType: 'reddit',
        urlOrQuery: sub,
        siteUrl: `https://www.reddit.com/${sub}/`,
        description: `Clean Reddit feed for ${sub}`,
      },
    ]
  }

  const normalizedUrl = /^https?:\/\//i.test(input) ? input : `https://${input}`
  let parsedUrl: URL
  try {
    parsedUrl = new URL(normalizedUrl)
  } catch {
    return []
  }

  // Smart protocol shortcuts for Reddit, GitHub repos, Lobsters tags
  if (parsedUrl.hostname.endsWith('reddit.com')) {
    const match = parsedUrl.pathname.match(/^\/(r\/[a-zA-Z0-9_]+)/)
    if (match) {
      return [
        {
          name: match[1],
          connectorType: 'reddit',
          urlOrQuery: match[1],
          siteUrl: `https://www.reddit.com/${match[1]}/`,
          description: `Subreddit stream (${match[1]})`,
        },
      ]
    }
  }

  if (parsedUrl.hostname === 'github.com') {
    const parts = parsedUrl.pathname.split('/').filter(Boolean)
    if (parts.length >= 2) {
      const repo = `${parts[0]}/${parts[1]}`
      const releasesFeed = `https://github.com/${repo}/releases.atom`
      return [
        {
          name: `${repo} Releases`,
          connectorType: 'rss',
          urlOrQuery: releasesFeed,
          siteUrl: `https://github.com/${repo}`,
          description: `Clean GitHub Atom feed for ${repo} releases`,
        },
      ]
    }
  }

  if (parsedUrl.hostname === 'bsky.app') {
    const profileMatch = parsedUrl.pathname.match(/^\/profile\/([a-zA-Z0-9._:-]+)/)
    if (profileMatch) {
      const handle = profileMatch[1].replace(/^@/, '')
      return [
        {
          name: `Bluesky @${handle}`,
          connectorType: 'bluesky',
          urlOrQuery: `actors:${handle}`,
          siteUrl: `https://bsky.app/profile/${handle}`,
          description: `Bluesky practitioner feed for @${handle}`,
        },
      ]
    }
  }

  if (parsedUrl.hostname === 'arxiv.org' || parsedUrl.hostname === 'rss.arxiv.org') {
    const catMatch = parsedUrl.pathname.match(
      /^\/(?:list|rss)\/([a-zA-Z0-9._-]+)/
    )
    if (catMatch) {
      const cat = catMatch[1]
      return [
        {
          name: `ArXiv (${cat})`,
          connectorType: 'arxiv',
          urlOrQuery: cat,
          siteUrl: `https://arxiv.org/list/${cat}/recent`,
          description: `ArXiv scientific preprint stream for ${cat}`,
        },
      ]
    }
  }

  if (parsedUrl.hostname === 'lobste.rs') {
    const tagMatch = parsedUrl.pathname.match(/^\/t\/([a-z0-9\-+.]+)/i)
    if (tagMatch) {
      const cleanTag = tagMatch[1].replace(/\.(?:rss|json|atom|xml)$/i, '')
      if (cleanTag) {
        return [
          {
            name: `Lobsters #${cleanTag}`,
            connectorType: 'lobsters',
            urlOrQuery: `tag:${cleanTag}`,
            siteUrl: `https://lobste.rs/t/${cleanTag}`,
          },
        ]
      }
    }
  }

  // Substack direct /feed probe fallback (Substack homepages sometimes rate-limit HTML while /feed is open XML)
  if (parsedUrl.hostname.endsWith('.substack.com') && !parsedUrl.pathname.endsWith('/feed')) {
    const feedUrl = `${parsedUrl.origin}/feed`
    try {
      const subRes = await cleanHttpFetch(feedUrl, {
        timeoutMs: SUBSTACK_FEED_TIMEOUT_MS,
      })
      if (subRes.ok) {
        const subText = await subRes.text()
        const parsed = parseFeedPayload(subText, feedUrl)
        if (parsed.items.length > 0 || parsed.feedTitle) {
          return [
            {
              name: parsed.feedTitle ?? parsedUrl.hostname,
              connectorType: 'rss',
              urlOrQuery: feedUrl,
              siteUrl: parsed.siteUrl ?? parsedUrl.origin,
              sampleCount: parsed.items.length,
            },
          ]
        }
      }
    } catch {
      // Fall through to normal HTML discovery
    }
  }

  // Fetch the URL and see if it is directly a feed or an HTML page with <link rel="alternate">
  const res = await cleanHttpFetch(parsedUrl.toString(), {
    timeoutMs: DISCOVER_PAGE_TIMEOUT_MS,
  })
  if (!res.ok) {
    throw new Error(`Could not reach ${parsedUrl.hostname} (HTTP ${res.status})`)
  }
  const body = await res.text()

  // Direct feed check
  try {
    const direct = parseFeedPayload(body, parsedUrl.toString())
    if (direct.items.length > 0 || direct.feedTitle) {
      return [
        {
          name: direct.feedTitle ?? parsedUrl.hostname,
          connectorType: 'rss',
          urlOrQuery: parsedUrl.toString(),
          siteUrl: direct.siteUrl ?? parsedUrl.origin,
          sampleCount: direct.items.length,
        },
      ]
    }
  } catch {
    // Not directly an XML/JSON feed — inspect HTML
  }

  const { document } = parseHTML(body)
  const pageTitle =
    document.querySelector('title')?.textContent?.trim() || parsedUrl.hostname
  const candidateUrls = new Set<string>()

  const linkEls = document.querySelectorAll('link[rel~="alternate"]')
  for (const el of linkEls) {
    const type = (el.getAttribute('type') ?? '').toLowerCase()
    const href = el.getAttribute('href')
    if (
      href &&
      (type.includes('rss') ||
        type.includes('atom') ||
        type.includes('xml') ||
        type.includes('json'))
    ) {
      candidateUrls.add(resolveUrlMaybe(href, parsedUrl.toString()))
    }
  }

  // YouTube channel ID extraction from HTML if needed
  if (parsedUrl.hostname.includes('youtube.com')) {
    const chanMatch = body.match(/"channelId":"(UC[a-zA-Z0-9_-]{20,})"/)
    if (chanMatch) {
      candidateUrls.add(
        `https://www.youtube.com/feeds/videos.xml?channel_id=${chanMatch[1]}`
      )
    }
  }

  // Common clean feed paths if no <link> tag was present
  if (candidateUrls.size === 0) {
    for (const suffix of [
      '/feed',
      '/rss.xml',
      '/atom.xml',
      '/feed.xml',
      '/index.xml',
    ]) {
      candidateUrls.add(new URL(suffix, parsedUrl.origin).toString())
    }
  }

  const verified: DiscoveredFeedCandidate[] = []
  await Promise.all(
    Array.from(candidateUrls)
      .slice(0, DISCOVER_MAX_PROBES)
      .map(async (feedUrl) => {
        try {
          const probe = await cleanHttpFetch(feedUrl, {
            timeoutMs: DISCOVER_PROBE_TIMEOUT_MS,
          })
          if (!probe.ok) return
          const text = await probe.text()
          const parsed = parseFeedPayload(text, feedUrl)
          if (parsed.items.length > 0 || parsed.feedTitle) {
            verified.push({
              name: parsed.feedTitle || pageTitle,
              connectorType: 'rss',
              urlOrQuery: feedUrl,
              siteUrl: parsed.siteUrl || parsedUrl.origin,
              sampleCount: parsed.items.length,
            })
          }
        } catch {
          // Ignore non-feed probe paths
        }
      })
  )

  verified.sort((a, b) => {
    const aComment = /\/comments?(?:\/|$)/i.test(a.urlOrQuery) ? 1 : 0
    const bComment = /\/comments?(?:\/|$)/i.test(b.urlOrQuery) ? 1 : 0
    if (aComment !== bComment) return aComment - bComment
    return (b.sampleCount ?? 0) - (a.sampleCount ?? 0)
  })

  return verified
}
