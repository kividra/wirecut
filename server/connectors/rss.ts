import { XMLParser } from 'fast-xml-parser'
import { parseHTML } from 'linkedom'
import type { DiscoveredFeedCandidate, Source } from '../../shared/types.ts'
import {
  type CitedPaperCandidate,
  extractCitedPapersFromIssueHtml,
  extractRichLeadFromHtml,
  getCuratorPublicationName,
  resolveCuratedPaperItems,
} from './curatorPapers.ts'
import {
  cleanHttpFetch,
  type FetchSourceResponse,
  type RawFetchedItem,
  safeIsoDate,
  stripHtmlToSnippet,
} from './types.ts'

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
  try {
    return new URL(href, baseUrl).toString()
  } catch {
    return href
  }
}

export function parseFeedPayload(
  body: string,
  feedUrl: string
): {
  feedTitle?: string
  siteUrl?: string
  items: RawFetchedItem[]
  itemHtmlByExternalId?: Map<string, string>
} {
  const trimmed = body.trim()
  const itemHtmlByExternalId = new Map<string, string>()

  const pickBestSnippet = (
    rawSummary: string,
    fullHtml: string,
    title: string
  ): string => {
    const cleanSummary = stripHtmlToSnippet(rawSummary)
    const normTitle = title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    const normSum = cleanSummary.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    const looksLikeTitleOrTeaser =
      cleanSummary.length < 95 ||
      normSum === normTitle ||
      (normTitle.length > 12 && normSum.includes(normTitle) && cleanSummary.length < title.length + 45)
    if (looksLikeTitleOrTeaser && fullHtml.length > 160) {
      const richLead = extractRichLeadFromHtml(fullHtml, title)
      if (richLead.length > cleanSummary.length + 25) {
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
      for (const entry of rawItems.slice(0, 40)) {
        const url = resolveUrlMaybe(
          String(entry.url ?? entry.external_url ?? ''),
          feedUrl
        )
        const title = stripHtmlToSnippet(
          entry.title ?? entry.summary ?? entry.content_text ?? '',
          200
        )
        if (!url || !title) continue
        const authorObj =
          asArray(entry.authors as Record<string, unknown>[])[0] ??
          (entry.author as Record<string, unknown> | undefined)
        const externalId = String(entry.id ?? url)
        const contentHtml = String(entry.content_html ?? '')
        if (contentHtml) itemHtmlByExternalId.set(externalId, contentHtml)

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
        itemHtmlByExternalId,
      }
    }
  }

  // 2. Parse XML (RSS 2.0, RSS 1.0/RDF, Atom 1.0)
  const parsed = xmlParser.parse(trimmed) as Record<string, unknown>

  // Atom 1.0
  if (parsed.feed && typeof parsed.feed === 'object') {
    const feed = parsed.feed as Record<string, unknown>
    const feedTitle = stripHtmlToSnippet(readText(feed.title), 140)
    const feedLinks = asArray(feed.link as Record<string, unknown>[])
    const altSite =
      feedLinks.find(
        (l) => !l['@_rel'] || l['@_rel'] === 'alternate'
      )?.['@_href'] ?? feedUrl

    const entries = asArray(feed.entry as Record<string, unknown>[])
    const items: RawFetchedItem[] = []

    for (const entry of entries.slice(0, 40)) {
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
      const title = stripHtmlToSnippet(readText(entry.title), 220)
      if (!url || !title) continue

      const externalId = readText(entry.id) || url
      const authorNode = asArray(entry.author as Record<string, unknown>[])[0]
      const author = authorNode ? readText(authorNode.name) : readText(entry['dc:creator'])
      const fullContent = readText(entry.content)
      const summaryRaw =
        readText(entry.summary) ||
        fullContent ||
        readText(entry['media:group'] && (entry['media:group'] as Record<string, unknown>)['media:description'])
      if (fullContent) itemHtmlByExternalId.set(externalId, fullContent)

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
      itemHtmlByExternalId,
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
    const feedTitle = stripHtmlToSnippet(readText(channel.title), 140)
    const siteLink = readText(channel.link) || feedUrl
    const rawItems = asArray(
      (channel.item ?? rssRoot.item) as Record<string, unknown>[]
    )
    const items: RawFetchedItem[] = []

    for (const item of rawItems.slice(0, 40)) {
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
      const title = stripHtmlToSnippet(readText(item.title), 220)
      if (!url || !title) continue

      const externalId = readText(item.guid) || url
      const commentsUrl = readText(item.comments) || null
      const author =
        readText(item['dc:creator']) || readText(item.author) || null
      const encodedHtml = readText(item['content:encoded'])
      const desc = readText(item.description) || encodedHtml
      if (encodedHtml) itemHtmlByExternalId.set(externalId, encodedHtml)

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
      itemHtmlByExternalId,
    }
  }

  throw new Error('Unrecognized RSS/Atom/JSON feed structure')
}

const MAX_RSS_RECENT_MS = 60 * 24 * 3600 * 1000
const MAX_RSS_FALLBACK_MS = 270 * 24 * 3600 * 1000

const CURATED_RESEARCH_RSS_HOSTS = new Set([
  'bair.berkeley.edu',
  'deepmind.google',
  'lilianweng.github.io',
  'interconnects.ai',
  'www.interconnects.ai',
  'magazine.sebastianraschka.com',
  'importai.substack.com',
  'thegradient.pub',
  'nlp.elvissaravia.com',
  'turingpost.com',
  'www.turingpost.com',
  'mail.bycloud.ai',
  'anthropic.com',
  'www.anthropic.com',
  'transformer-circuits.pub',
  'distill.pub',
  'blog.iclr.cc',
  'blog.neurips.cc',
  'metr.org',
  'epoch.ai',
  'openai.com',
  'huggingface.co',
  'raw.githubusercontent.com',
])

const INDUSTRY_POLICY_RSS_HOSTS = new Set([
  'deepmind.google',
  'openai.com',
  'anthropic.com',
  'www.anthropic.com',
  'epoch.ai',
  'importai.substack.com',
])

async function fetchForumGraphqlPosts(
  host: 'www.alignmentforum.org' | 'www.lesswrong.com',
  forumName: string
): Promise<RawFetchedItem[] | null> {
  try {
    const afterDate = new Date(Date.now() - 180 * 24 * 3600 * 1000)
      .toISOString()
      .slice(0, 10)
    const res = await fetch(`https://${host}/graphql`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Wirecut/1.0 (+https://github.com/kividra/wirecut)',
      },
      body: JSON.stringify({
        query: `{ posts(input: { terms: { view: "top", after: "${afterDate}", limit: 20 } }) { results { _id title pageUrl baseScore commentCount postedAt user { displayName } contents { plaintextDescription } } } }`,
      }),
      signal: AbortSignal.timeout(9000),
    })
    if (!res.ok) return null
    const payload = (await res.json()) as {
      data?: {
        posts?: {
          results?: Array<{
            _id?: string
            title?: string
            pageUrl?: string
            baseScore?: number
            commentCount?: number
            postedAt?: string
            user?: { displayName?: string }
            contents?: { plaintextDescription?: string }
          }>
        }
      }
    }
    const posts = payload.data?.posts?.results ?? []
    if (posts.length === 0) return null

    const items: RawFetchedItem[] = []
    for (const p of posts) {
      const id = String(p._id ?? '').trim()
      const title = stripHtmlToSnippet(p.title ?? '', 220)
      const url = String(p.pageUrl ?? '').trim()
      const karma = Number(p.baseScore ?? 0)
      if (!id || !title || !url || karma < 25) continue

      items.push({
        externalId: `${forumName.toLowerCase().replace(/\s+/g, '-')}-${id}`,
        url,
        title,
        author: p.user?.displayName ? String(p.user.displayName) : null,
        snippet: stripHtmlToSnippet(p.contents?.plaintextDescription ?? '', 380),
        publishedAt: safeIsoDate(p.postedAt),
        commentsUrl: url,
        scorePoints: karma,
        commentCount: Number(p.commentCount ?? 0),
        rawMeta: {
          signalKind: 'specialist_endorsement',
          forumName,
          forumKarma: karma,
        },
      })
    }
    return items.length > 0 ? items : null
  } catch {
    return null
  }
}

export async function fetchRssSource(
  source: Source
): Promise<FetchSourceResponse> {
  // Alignment Forum & LessWrong: prefer GraphQL to retrieve genuine specialist karma (baseScore)
  let sourceHost = ''
  try {
    sourceHost = new URL(source.urlOrQuery).hostname.toLowerCase()
  } catch {
    // ignore malformed URL
  }
  if (
    sourceHost === 'www.alignmentforum.org' ||
    sourceHost === 'alignmentforum.org'
  ) {
    const gqlItems = await fetchForumGraphqlPosts(
      'www.alignmentforum.org',
      'Alignment Forum'
    )
    if (gqlItems) return { items: gqlItems }
  } else if (
    sourceHost === 'www.lesswrong.com' ||
    sourceHost === 'lesswrong.com'
  ) {
    const gqlItems = await fetchForumGraphqlPosts(
      'www.lesswrong.com',
      'LessWrong'
    )
    if (gqlItems) return { items: gqlItems }
  }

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

  // Drop stale multi-year archive entries that many blogs keep in their Atom/RSS XML
  const nowMs = Date.now()
  const recentItems = parsed.items.filter((it) => {
    const t = new Date(it.publishedAt).getTime()
    return Number.isNaN(t) || nowMs - t <= MAX_RSS_RECENT_MS
  })

  let filteredItems = recentItems
  if (filteredItems.length === 0) {
    // Slow-cadence research blogs (e.g. Lil'Log): keep up to 4 posts within 9 months
    filteredItems = parsed.items
      .filter((it) => {
        const t = new Date(it.publishedAt).getTime()
        return !Number.isNaN(t) && nowMs - t <= MAX_RSS_FALLBACK_MS
      })
      .sort(
        (a, b) =>
          new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime()
      )
      .slice(0, 4)
  }

  if (CURATED_RESEARCH_RSS_HOSTS.has(sourceHost)) {
    const isAnthropicMirror =
      sourceHost === 'raw.githubusercontent.com' &&
      /anthropic/i.test(`${source.name} ${source.urlOrQuery}`)
    const isPolicySource =
      INDUSTRY_POLICY_RSS_HOSTS.has(sourceHost) || isAnthropicMirror
    const isHfBlog =
      sourceHost === 'huggingface.co' && /\/blog/i.test(source.urlOrQuery)
    const isConferenceBlog =
      sourceHost === 'blog.iclr.cc' || sourceHost === 'blog.neurips.cc'

    filteredItems = filteredItems.map((it) => {
      let contentKind:
        | 'opportunity'
        | 'essay'
        | 'release'
        | 'industry_policy' = 'essay'
      if (
        isConferenceBlog &&
        /\b(submission|call for|cfp|prize|award|workshop|fellowship|grant|track|policy)\b/i.test(
          it.title
        )
      ) {
        contentKind = 'opportunity'
      } else if (isHfBlog) {
        contentKind = 'release'
      } else if (isPolicySource) {
        contentKind = 'industry_policy'
      }
      return {
        ...it,
        rawMeta: {
          ...it.rawMeta,
          signalKind: 'specialist_endorsement',
          editorialSource: source.name,
          contentKind,
        },
      }
    })
  }

  // Extract human-curated ArXiv paper citations & editorial breakdowns from research digests/newsletters
  const curatorName =
    getCuratorPublicationName(source.urlOrQuery) ??
    getCuratorPublicationName(source.siteUrl)
  if (curatorName && parsed.itemHtmlByExternalId && parsed.itemHtmlByExternalId.size > 0) {
    const candidates: CitedPaperCandidate[] = []
    const recentForExtraction = [...filteredItems]
      .sort(
        (a, b) =>
          new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime()
      )
      .slice(0, 6)

    for (const issue of recentForExtraction) {
      const html = parsed.itemHtmlByExternalId.get(issue.externalId)
      if (!html) continue
      const extracted = extractCitedPapersFromIssueHtml({
        html,
        curatorName,
        issueTitle: issue.title,
        issueUrl: issue.url,
        issuePublishedAt: issue.publishedAt,
      })
      candidates.push(...extracted)
    }

    if (candidates.length > 0) {
      const paperItems = await resolveCuratedPaperItems(candidates)
      if (paperItems.length > 0) {
        filteredItems = [...filteredItems, ...paperItems]
      }
    }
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

  if (parsedUrl.hostname === 'lobste.rs') {
    const tagMatch = parsedUrl.pathname.match(/^\/t\/([a-z0-9\-+.]+)/i)
    if (tagMatch) {
      return [
        {
          name: `Lobsters #${tagMatch[1]}`,
          connectorType: 'lobsters',
          urlOrQuery: `tag:${tagMatch[1]}`,
          siteUrl: `https://lobste.rs/t/${tagMatch[1]}`,
        },
      ]
    }
  }

  // Fetch the URL and see if it is directly a feed or an HTML page with <link rel="alternate">
  const res = await cleanHttpFetch(parsedUrl.toString(), { timeoutMs: 10000 })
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
      .slice(0, 6)
      .map(async (feedUrl) => {
        try {
          const probe = await cleanHttpFetch(feedUrl, { timeoutMs: 7000 })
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

  return verified
}
