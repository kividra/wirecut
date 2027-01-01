import { XMLParser } from 'fast-xml-parser'
import {
  HN_SEARCH_MIN_POINTS,
  HN_TOPIC_MIN_POINTS,
  ISO_DATE_LENGTH,
  MAX_ARXIV_CATEGORIES,
  MS_PER_DAY,
  SNIPPET_MAX_CHARS,
  TITLE_MAX_CHARS,
} from '../../shared/constants.ts'
import type { Source } from '../../shared/types.ts'
import { fetchRssSource, parseFeedPayload } from './rss.ts'
import {
  cleanHttpFetch,
  type FetchSourceResponse,
  type RawFetchedItem,
  safeIsoDate,
  stripHtmlToSnippet,
} from './types.ts'

const MS_PER_SECOND = 1000
const HN_TOPIC_MAX_SUBQUERIES = 3
const HN_TOPIC_LOOKBACK_DAYS = 180
const HN_TOPIC_HITS_PER_QUERY = 15
const HN_TOPIC_MAX_ITEMS = 20
const HN_FRONTPAGE_HITS = 35
const HN_BEST_MIN_POINTS = 120
const HN_SEARCH_LOOKBACK_DAYS = 30
const HN_SEARCH_HITS = 25
const LOBSTERS_MAX_ITEMS = 35
const REDDIT_HOT_LIMIT = 25
const GITHUB_SEARCH_PER_PAGE = 15
const GITHUB_DESC_MAX_CHARS = 260
const BSKY_MAX_ACTORS = 5
const BSKY_POSTS_PER_ACTOR = 10
const BSKY_TITLE_MAX_CHARS = 120
const BSKY_EXTERNAL_TITLE_MIN_CHARS = 8
const ARXIV_CATEGORY_TIMEOUT_MS = 10000
const ARXIV_CATEGORY_ITEMS_PER_CAT = 25
const ARXIV_VETTED_MAX_RESULTS = 35
const ARXIV_SEARCH_MAX_RESULTS = 25
const ARXIV_API_TIMEOUT_MS = 12000
const ARXIV_MIN_TITLE_TERM_CHARS = 3
const ARXIV_SUMMARY_MAX_CHARS = 1200
const ARXIV_VETTED_MIN_SUMMARY_CHARS = 120
const ARXIV_MAX_AUTHORS = 3
const ARXIV_COMMENT_MAX_CHARS = 160
const ARXIV_FALLBACK_PREPRINT_TARGET = 4
const IZATION_SUFFIX = 'ization'
const ATION_SUFFIX = 'ation'

const arxivXml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  trimValues: true,
})

const LOW_SUBSTANCE_RESEARCH_HOSTS = new Set([
  'theregister.com',
  'www.theregister.com',
  'fortune.com',
  'www.fortune.com',
  'forbes.com',
  'www.forbes.com',
  'businessinsider.com',
  'www.businessinsider.com',
  'scmp.com',
  'www.scmp.com',
  'dailymail.co.uk',
  'www.dailymail.co.uk',
  'techcrunch.com',
  'www.techcrunch.com',
  'theverge.com',
  'www.theverge.com',
  'wired.com',
  'www.wired.com',
])

// 1. Hacker News (Frontpage, High-Signal Research Discussions & Algolia Topic Search)
export async function fetchHackerNewsSource(
  source: Source
): Promise<FetchSourceResponse> {
  const q = source.urlOrQuery.trim()

  // 1a. High-signal exact-title HN topic discussions (tabloid-filtered)
  if (/^hn-(?:topic|research):/i.test(q)) {
    const rawExpr = q.replace(/^hn-(?:topic|research):/i, '').trim()
    const subQueries = rawExpr
      .split('||')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, HN_TOPIC_MAX_SUBQUERIES)
    const minUnix = Math.floor(
      (Date.now() - HN_TOPIC_LOOKBACK_DAYS * MS_PER_DAY) / MS_PER_SECOND
    )

    const hitsById = new Map<string, Record<string, unknown>>()
    await Promise.all(
      subQueries.map(async (subQ) => {
        try {
          const endpoint = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(
            subQ
          )}&restrictSearchableAttributes=title,url&typoTolerance=false&tags=story&numericFilters=created_at_i>${minUnix},points>=${HN_TOPIC_MIN_POINTS}&hitsPerPage=${HN_TOPIC_HITS_PER_QUERY}`
          const res = await cleanHttpFetch(endpoint, {
            accept: 'application/json',
          })
          if (!res.ok) return
          const data = (await res.json()) as {
            hits?: Array<Record<string, unknown>>
          }
          for (const hit of data.hits ?? []) {
            const oid = String(hit.objectID ?? '')
            if (oid && !hitsById.has(oid)) {
              hitsById.set(oid, hit)
            }
          }
        } catch {
          // ignore individual sub-query failure if others succeed
        }
      })
    )

    const rankedHits = Array.from(hitsById.values())
      .filter((hit) => {
        const title = String(hit.title ?? '').trim()
        if (!title) return false
        if (/^(Launch HN|Ask HN|Tell HN):/i.test(title)) return false
        const urlStr = String(hit.url ?? '')
        if (urlStr) {
          try {
            const host = new URL(urlStr).hostname.toLowerCase()
            if (LOW_SUBSTANCE_RESEARCH_HOSTS.has(host)) return false
          } catch {
            // keep if URL isn't parseable
          }
        }
        return true
      })
      .sort(
        (a, b) =>
          Number(b.points ?? 0) +
          Number(b.num_comments ?? 0) -
          (Number(a.points ?? 0) + Number(a.num_comments ?? 0))
      )
      .slice(0, HN_TOPIC_MAX_ITEMS)

    const items: RawFetchedItem[] = []
    for (const hit of rankedHits) {
      const objectId = String(hit.objectID ?? '')
      const title = stripHtmlToSnippet(hit.title ?? '', TITLE_MAX_CHARS)
      if (!objectId || !title) continue
      const commentsUrl = `https://news.ycombinator.com/item?id=${objectId}`
      const url = hit.url ? String(hit.url) : commentsUrl
      const pts = Number(hit.points ?? 0)
      const cmts = Number(hit.num_comments ?? 0)
      const storyText = hit.story_text ? stripHtmlToSnippet(hit.story_text) : ''
      items.push({
        externalId: `hn-${objectId}`,
        url,
        title,
        author: hit.author ? String(hit.author) : null,
        snippet: storyText || '',
        publishedAt: safeIsoDate(hit.created_at),
        commentsUrl,
        scorePoints: pts,
        commentCount: cmts,
        rawMeta: {
          signalKind: 'generalist_discussion',
          hnId: objectId,
          hnPoints: pts,
          hnComments: cmts,
          researchDiscussion: true,
        },
      })
    }

    return { items }
  }

  let endpoint: string

  if (q === 'top' || q === 'front_page') {
    endpoint = `https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=${HN_FRONTPAGE_HITS}`
  } else if (q === 'best') {
    endpoint = `https://hn.algolia.com/api/v1/search?tags=story&numericFilters=points>${HN_BEST_MIN_POINTS}&hitsPerPage=${HN_FRONTPAGE_HITS}`
  } else {
    const rawSearch = q.replace(/^search:/i, '').trim()
    const minUnix = Math.floor(
      (Date.now() - HN_SEARCH_LOOKBACK_DAYS * MS_PER_DAY) / MS_PER_SECOND
    )
    // Algolia ignores literal "OR" and treats space-separated words as strict AND.
    // Convert "primary anchor1 OR anchor2" or "term1 OR term2" cleanly using optionalWords.
    if (/\s+OR\s+/i.test(rawSearch)) {
      const parts = rawSearch
        .split(/\s+OR\s+/i)
        .map((s) => s.trim())
        .filter(Boolean)
      const optionalList = parts.flatMap((p) =>
        p.replace(/"/g, '').split(/\s+/).filter(Boolean)
      )
      const cleanQuery = parts.join(' ')
      const optionalParam = optionalList.join(',')
      endpoint = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(
        cleanQuery
      )}&optionalWords=${encodeURIComponent(
        optionalParam
      )}&typoTolerance=false&tags=story&numericFilters=created_at_i>${minUnix},points>${HN_SEARCH_MIN_POINTS}&hitsPerPage=${HN_SEARCH_HITS}`
    } else {
      endpoint = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(
        rawSearch
      )}&typoTolerance=false&tags=story&numericFilters=created_at_i>${minUnix},points>${HN_SEARCH_MIN_POINTS}&hitsPerPage=${HN_SEARCH_HITS}`
    }
  }

  const res = await cleanHttpFetch(endpoint, {
    accept: 'application/json',
  })
  if (!res.ok) throw new Error(`HN API HTTP ${res.status}`)

  const data = (await res.json()) as {
    hits?: Array<Record<string, unknown>>
  }
  const items: RawFetchedItem[] = []

  for (const hit of data.hits ?? []) {
    const objectId = String(hit.objectID ?? '')
    const title = stripHtmlToSnippet(hit.title ?? '', TITLE_MAX_CHARS)
    if (!objectId || !title) continue

    const commentsUrl = `https://news.ycombinator.com/item?id=${objectId}`
    const url = hit.url ? String(hit.url) : commentsUrl
    const pts = Number(hit.points ?? 0)
    const cmts = Number(hit.num_comments ?? 0)

    items.push({
      externalId: `hn-${objectId}`,
      url,
      title,
      author: hit.author ? String(hit.author) : null,
      snippet: hit.story_text ? stripHtmlToSnippet(hit.story_text) : '',
      publishedAt: safeIsoDate(hit.created_at),
      commentsUrl,
      scorePoints: pts,
      commentCount: cmts,
      rawMeta: {
        signalKind: 'generalist_discussion',
        hnId: objectId,
        hnPoints: pts,
        hnComments: cmts,
      },
    })
  }

  return { items }
}

// 2. Lobsters (Frontpage & Tag JSON streams)
export async function fetchLobstersSource(
  source: Source
): Promise<FetchSourceResponse> {
  const q = source.urlOrQuery.trim()
  let endpoint = 'https://lobste.rs/hottest.json'
  if (q.startsWith('tag:')) {
    const tag = q.slice('tag:'.length).trim()
    endpoint = `https://lobste.rs/t/${encodeURIComponent(tag)}.json`
  } else if (q === 'newest') {
    endpoint = 'https://lobste.rs/newest.json'
  }

  const res = await cleanHttpFetch(endpoint, {
    etag: source.etag,
    lastModified: source.lastModified,
    accept: 'application/json',
  })
  if (res.status === 304) return { notModified: true, items: [] }
  if (!res.ok) throw new Error(`Lobsters HTTP ${res.status}`)

  const stories = (await res.json()) as Array<Record<string, unknown>>
  const items: RawFetchedItem[] = []

  for (const s of stories.slice(0, LOBSTERS_MAX_ITEMS)) {
    const shortId = String(s.short_id ?? '')
    const title = stripHtmlToSnippet(s.title ?? '', TITLE_MAX_CHARS)
    if (!shortId || !title) continue

    const commentsUrl =
      s.comments_url
        ? String(s.comments_url)
        : `https://lobste.rs/s/${shortId}`
    const url = s.url ? String(s.url) : commentsUrl
    const tags = Array.isArray(s.tags) ? (s.tags as string[]).join(', ') : ''
    const desc = stripHtmlToSnippet(s.description_plain ?? s.description ?? '')

    items.push({
      externalId: `lob-${shortId}`,
      url,
      title,
      author: s.submitter_user ? String(s.submitter_user) : null,
      snippet: desc || (tags ? `Tags: ${tags}` : ''),
      publishedAt: safeIsoDate(s.created_at),
      commentsUrl,
      scorePoints: Number(s.score ?? 0),
      commentCount: Number(s.comment_count ?? 0),
      rawMeta: { shortId, tags: s.tags },
    })
  }

  return {
    etag: res.headers.get('etag'),
    lastModified: res.headers.get('last-modified'),
    items,
  }
}

// 3. Reddit (Public JSON with automatic Atom RSS fallback)
export async function fetchRedditSource(
  source: Source
): Promise<FetchSourceResponse> {
  const q = source.urlOrQuery.trim().replace(/^\/+|\/+$/g, '')
  const subPath = q.startsWith('r/') ? q : `r/${q}`
  const jsonUrl = `https://www.reddit.com/${subPath}/hot.json?limit=${REDDIT_HOT_LIMIT}&raw_json=1`

  const res = await cleanHttpFetch(jsonUrl, { accept: 'application/json' })
  if (res.ok) {
    const payload = (await res.json()) as {
      data?: { children?: Array<{ data: Record<string, unknown> }> }
    }
    const children = payload.data?.children ?? []
    const items: RawFetchedItem[] = []

    for (const child of children) {
      const post = child.data
      if (!post || post.stickied) continue
      const id = String(post.id ?? '')
      const title = stripHtmlToSnippet(post.title ?? '', TITLE_MAX_CHARS)
      if (!id || !title) continue

      const permalink = `https://www.reddit.com${String(post.permalink ?? '')}`
      const isSelf = Boolean(post.is_self)
      let externalUrl = permalink
      if (!isSelf && post.url) {
        try {
          const resolved = new URL(String(post.url), 'https://www.reddit.com')
          if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
            externalUrl = resolved.toString()
          }
        } catch {
          externalUrl = permalink
        }
      }

      items.push({
        externalId: `t3_${id}`,
        url: externalUrl,
        title,
        author: post.author ? `u/${String(post.author)}` : null,
        snippet: stripHtmlToSnippet(post.selftext ?? '', SNIPPET_MAX_CHARS),
        publishedAt:
          Number.isFinite(Number(post.created_utc)) && Number(post.created_utc) > 0
            ? safeIsoDate(
                new Date(Number(post.created_utc) * MS_PER_SECOND).toISOString()
              )
            : new Date().toISOString(),
        commentsUrl: permalink,
        scorePoints: Number(post.score ?? 0),
        commentCount: Number(post.num_comments ?? 0),
        rawMeta: { subreddit: post.subreddit, permalink },
      })
    }

    return { items }
  }

  // Fallback to Reddit's clean Atom RSS endpoint if JSON returns 429/403
  const rssUrl = `https://www.reddit.com/${subPath}.rss`
  const rssRes = await cleanHttpFetch(rssUrl)
  if (!rssRes.ok) {
    throw new Error(`Reddit HTTP ${res.status} / RSS ${rssRes.status}`)
  }
  const xml = await rssRes.text()
  const parsed = parseFeedPayload(xml, rssUrl)
  return {
    items: parsed.items.map((it) => ({
      ...it,
      commentsUrl: it.commentsUrl ?? it.url,
    })),
  }
}

// 4. GitHub (Dynamic Search Query for Fresh Notable Projects)
export async function fetchGitHubSource(
  source: Source
): Promise<FetchSourceResponse> {
  const rawQuery = source.urlOrQuery.replace(/^search:/i, '').trim()
  const effectiveQuery = rawQuery.replace(
    /\b(pushed|created):>(\d+)d\b/gi,
    (_m, field: string, daysStr: string) => {
      const days = Math.max(1, Number(daysStr))
      const isoDate = new Date(Date.now() - days * MS_PER_DAY)
        .toISOString()
        .slice(0, ISO_DATE_LENGTH)
      return `${field.toLowerCase()}:>${isoDate}`
    }
  )

  const endpoint = `https://api.github.com/search/repositories?q=${encodeURIComponent(
    effectiveQuery
  )}&sort=stars&order=desc&per_page=${GITHUB_SEARCH_PER_PAGE}`

  const res = await cleanHttpFetch(endpoint, {
    accept: 'application/vnd.github+json',
  })
  if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`)

  const payload = (await res.json()) as {
    items?: Array<Record<string, unknown>>
  }
  const items: RawFetchedItem[] = []

  for (const repo of payload.items ?? []) {
    const fullName = String(repo.full_name ?? '')
    const htmlUrl = String(repo.html_url ?? '')
    if (!fullName || !htmlUrl) continue

    const desc = stripHtmlToSnippet(repo.description ?? '', GITHUB_DESC_MAX_CHARS)
    const lang = repo.language ? ` [${String(repo.language)}]` : ''
    const stars = Number(repo.stargazers_count ?? 0)

    items.push({
      externalId: `gh-repo-${String(repo.id ?? fullName)}`,
      url: htmlUrl,
      title: `${fullName}${lang} — ${desc || 'Notable GitHub repository'}`,
      author:
        repo.owner && typeof repo.owner === 'object'
          ? String((repo.owner as Record<string, unknown>).login ?? '')
          : null,
      snippet: `${stars.toLocaleString()} ★ · ${desc}`,
      publishedAt: safeIsoDate(repo.created_at ?? repo.pushed_at),
      scorePoints: stars,
      commentCount: Number(repo.open_issues_count ?? 0),
      rawMeta: {
        signalKind: 'practitioner_adoption',
        contentKind: 'release',
        githubStars: stars,
      },
    })
  }

  return { items }
}

// 5. Bluesky Public ATProto API (Unauthenticated getAuthorFeed)
export async function fetchBlueskySource(
  source: Source
): Promise<FetchSourceResponse> {
  const raw = source.urlOrQuery.trim()
  const actors = raw.startsWith('actors:')
    ? raw
        .slice('actors:'.length)
        .split(',')
        .map((s) => s.trim().replace(/^@/, ''))
        .filter(Boolean)
    : raw.includes('.') && !raw.includes(' ')
    ? [raw.replace(/^@/, '')]
    : ['simonwillison.net', 'jvns.ca', 'mitchellh.com']

  const allPosts: Array<Record<string, unknown>> = []
  const actorResults = await Promise.allSettled(
    actors.slice(0, BSKY_MAX_ACTORS).map(async (actor) => {
      const endpoint = `https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(
        actor
      )}&filter=posts_no_replies&limit=${BSKY_POSTS_PER_ACTOR}`
      const res = await cleanHttpFetch(endpoint, { accept: 'application/json' })
      if (!res.ok) return
      const payload = (await res.json()) as {
        feed?: Array<{ post?: Record<string, unknown> }>
      }
      for (const entry of payload.feed ?? []) {
        if (entry.post) allPosts.push(entry.post)
      }
    })
  )
  if (
    actorResults.length > 0 &&
    actorResults.every((r) => r.status === 'rejected')
  ) {
    throw actorResults[0].reason
  }

  const items: RawFetchedItem[] = []
  for (const post of allPosts) {
    const uri = String(post.uri ?? '')
    const authorObj = (post.author ?? {}) as Record<string, unknown>
    const handle = String(authorObj.handle ?? '')
    const displayName = String(authorObj.displayName ?? handle)
    const record = (post.record ?? {}) as Record<string, unknown>
    const text = stripHtmlToSnippet(record.text ?? '', SNIPPET_MAX_CHARS)
    const rkey = uri.split('/').pop() ?? ''
    if (!handle || !rkey || !text) continue

    const postPermalink = `https://bsky.app/profile/${handle}/post/${rkey}`

    let externalUrl = postPermalink
    let title = stripHtmlToSnippet(text, BSKY_TITLE_MAX_CHARS)
    const embed = post.embed as Record<string, unknown> | undefined
    if (
      embed &&
      embed.$type === 'app.bsky.embed.external#view' &&
      embed.external &&
      typeof embed.external === 'object'
    ) {
      const ext = embed.external as Record<string, unknown>
      if (ext.uri && String(ext.uri).startsWith('http')) {
        externalUrl = String(ext.uri)
      }
      if (
        ext.title &&
        String(ext.title).trim().length > BSKY_EXTERNAL_TITLE_MIN_CHARS
      ) {
        title = stripHtmlToSnippet(ext.title, TITLE_MAX_CHARS)
      }
    }

    items.push({
      externalId: uri,
      url: externalUrl,
      title,
      author: `@${handle} (${displayName})`,
      snippet: text,
      publishedAt: safeIsoDate(record.createdAt ?? post.indexedAt),
      commentsUrl: postPermalink,
      scorePoints: Number(post.likeCount ?? 0) + Number(post.repostCount ?? 0),
      commentCount: Number(post.replyCount ?? 0),
    })
  }

  return { items }
}

const PEER_REVIEW_VENUE_RE =
  /\b(ICLR|NeurIPS|NIPS|ICML|COLT|ACL|EMNLP|NAACL|CVPR|ICCV|ECCV|AAAI|AISTATS|UAI|JMLR|TMLR|Nature|Science|PRL|PNAS|Cell|STOC|FOCS|SODA|SOSP|OSDI|SIGCOMM|PLDI|POPL|ICSE|CHI|KDD|TheWebConf|WWW(?!\.))(?:\s*['’]?\s*(20\d{2}))?/i

export type PeerReviewTier = 'oral' | 'spotlight' | 'accepted' | 'under_review'

export function extractVenueFromText(
  commentText: string,
  journalRef = ''
): { venue: string; tier: PeerReviewTier } | null {
  const combined = `${commentText} ${journalRef}`.trim()
  if (!combined) return null
  if (/\b(withdrawn|rejected|desk\s+reject)\b/i.test(combined)) return null

  const match = combined.match(PEER_REVIEW_VENUE_RE)
  if (!match) return null

  const venueName = match[1]
  const year = match[2] ? ` ${match[2]}` : ''
  const isUnderReview =
    /\b(submitted\s+to|under\s+review|conference\s+submission)\b/i.test(
      combined
    ) && !/\b(accepted|oral|spotlight|poster|published|best\s+paper)\b/i.test(combined)

  if (isUnderReview) {
    return {
      venue: `Under review · ${venueName}${year}`,
      tier: 'under_review',
    }
  }
  if (/\b(oral|best\s+paper|outstanding\s+paper)\b/i.test(combined)) {
    return {
      venue: `${venueName}${year} Oral`,
      tier: 'oral',
    }
  }
  if (/\b(spotlight)\b/i.test(combined)) {
    return {
      venue: `${venueName}${year} Spotlight`,
      tier: 'spotlight',
    }
  }
  return {
    venue: `${venueName}${year}`,
    tier: 'accepted',
  }
}

const KNOWN_DOTLESS_ARXIV_ARCHIVES = new Set([
  'quant-ph',
  'hep-th',
  'hep-ph',
  'hep-ex',
  'hep-lat',
  'gr-qc',
  'nucl-th',
  'nucl-ex',
  'math-ph',
  'astro-ph',
  'cond-mat',
  'nlin',
  'physics',
  'math',
  'cs',
  'stat',
  'econ',
  'eess',
  'q-bio',
  'q-fin',
])

const DOTTED_ARXIV_CAT_RE = /^[a-z-]+\.[A-Za-z-]+$/

export function isPureArxivCategoryList(rawQuery: string): boolean {
  const q = rawQuery.trim()
  if (!q) return false
  if (/\b(?:AND|OR|NOT)\b/.test(q)) return false
  if (/\b(?:ti|abs|au|all|co|jr|rn):/i.test(q)) return false
  const parts = q
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.length === 0) return false
  return parts.every((part) => {
    const hasCatPrefix = /^cat:/i.test(part)
    const token = part.replace(/^cat:/i, '').trim()
    if (!token) return false
    if (DOTTED_ARXIV_CAT_RE.test(token)) return true
    if (KNOWN_DOTLESS_ARXIV_ARCHIVES.has(token.toLowerCase())) return true
    return hasCatPrefix && /^[a-z-]+$/i.test(token)
  })
}

// 6. ArXiv General Scientific Preprints (Category RSS feeds & structured search across any discipline)
export async function fetchArxivSource(
  source: Source
): Promise<FetchSourceResponse> {
  const q = source.urlOrQuery.trim()

  // Gracefully ignore legacy AI-only source prefixes until DB migration mutes them
  if (
    q.startsWith('openreview:') ||
    q.startsWith('openreview-venues:') ||
    q.startsWith('hf:')
  ) {
    return { items: [] }
  }

  // 6a. Pure category/archive list fast CDN shortcut (e.g. cs.DC,cs.DB, quant-ph, physics.soc-ph)
  const isPureCategoryList = isPureArxivCategoryList(q)

  if (isPureCategoryList) {
    const catMatches = q
      .split(',')
      .map((part) => part.trim().replace(/^cat:/i, '').trim())
      .filter(Boolean)
    const combined: RawFetchedItem[] = []
    const catResults = await Promise.allSettled(
      catMatches.slice(0, MAX_ARXIV_CATEGORIES).map(async (cat) => {
        const rssUrl = `https://rss.arxiv.org/rss/${cat}`
        const res = await cleanHttpFetch(rssUrl, {
          timeoutMs: ARXIV_CATEGORY_TIMEOUT_MS,
        })
        if (!res.ok) return
        const xml = await res.text()
        const parsed = parseFeedPayload(xml, rssUrl)
        for (const item of parsed.items.slice(0, ARXIV_CATEGORY_ITEMS_PER_CAT)) {
          combined.push({
            ...item,
            title: item.title.startsWith('[Paper]')
              ? item.title
              : `[Paper] ${item.title}`,
            rawMeta: { signalKind: 'unvetted_preprint' },
          })
        }
      })
    )
    if (
      catResults.length > 0 &&
      catResults.every((r) => r.status === 'rejected')
    ) {
      throw catResults[0].reason
    }
    return { items: combined }
  }

  // 6b. Structured ArXiv Atom Search API (supports `arxiv-vetted:` prefix to prioritize venue-accepted papers)
  const isVettedMode = q.startsWith('arxiv-vetted:')
  const arxivExpr = isVettedMode ? q.slice('arxiv-vetted:'.length).trim() : q
  const maxResults = isVettedMode
    ? ARXIV_VETTED_MAX_RESULTS
    : ARXIV_SEARCH_MAX_RESULTS

  const endpoint = `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(
    arxivExpr
  )}&sortBy=submittedDate&sortOrder=descending&max_results=${maxResults}`

  const res = await cleanHttpFetch(endpoint, {
    accept: 'application/atom+xml',
    timeoutMs: ARXIV_API_TIMEOUT_MS,
  })
  if (!res.ok) throw new Error(`ArXiv HTTP ${res.status}`)

  const xml = await res.text()
  const parsed = arxivXml.parse(xml) as {
    feed?: { entry?: Record<string, unknown> | Array<Record<string, unknown>> }
  }

  const rawEntries = parsed.feed?.entry
    ? Array.isArray(parsed.feed.entry)
      ? parsed.feed.entry
      : [parsed.feed.entry]
    : []

  // Extract unstemmed ti: terms so Lucene over-stemming (e.g. "generalization" matching "Generation") is rejected
  const requiredTitleTerms: string[] = []
  for (const m of arxivExpr.matchAll(/ti:(?:"([^"]+)"|([^\s()]+))/gi)) {
    const rawTerm = (m[1] || m[2] || '').trim().toLowerCase()
    if (rawTerm.length >= ARXIV_MIN_TITLE_TERM_CHARS) {
      requiredTitleTerms.push(rawTerm)
    }
  }
  const matchesArxivTitleTerms = (titleStr: string, summaryStr: string): boolean => {
    if (requiredTitleTerms.length === 0) return true
    const hay = `${titleStr} ${summaryStr}`
      .toLowerCase()
      .replace(/[-_]/g, ' ')
      .replace(/\s+/g, ' ')
    return requiredTitleTerms.some((term) => {
      const norm = term.replace(/[-_]/g, ' ').replace(/\s+/g, ' ').trim()
      if (hay.includes(norm)) return true
      // Allow morphological suffix for single research stems (generalization -> generalize/generalizing, NOT generation)
      if (
        !norm.includes(' ') &&
        norm.length > IZATION_SUFFIX.length &&
        norm.endsWith(IZATION_SUFFIX)
      ) {
        return hay.includes(norm.slice(0, -ATION_SUFFIX.length))
      }
      return false
    })
  }

  const acceptedItems: RawFetchedItem[] = []
  const preprintItems: RawFetchedItem[] = []

  for (const entry of rawEntries) {
    const idUrl = String(entry.id ?? '').trim()
    const title = stripHtmlToSnippet(entry.title ?? '', TITLE_MAX_CHARS)
    const rawSummary = stripHtmlToSnippet(
      entry.summary ?? '',
      ARXIV_SUMMARY_MAX_CHARS
    )
    if (!idUrl || !title) continue
    if (isVettedMode) {
      if (rawSummary.length < ARXIV_VETTED_MIN_SUMMARY_CHARS) continue
      if (!matchesArxivTitleTerms(title, rawSummary)) continue
    }

    const authorsRaw = entry.author
      ? Array.isArray(entry.author)
        ? entry.author
        : [entry.author]
      : []
    const authorNames = authorsRaw
      .map((a) => String((a as Record<string, unknown>).name ?? ''))
      .filter(Boolean)
      .slice(0, ARXIV_MAX_AUTHORS)
      .join(', ')

    const commentNode = entry['arxiv:comment']
    const commentText =
      typeof commentNode === 'object' && commentNode !== null
        ? String((commentNode as Record<string, unknown>)['#text'] ?? '')
        : String(commentNode ?? '')
    const journalNode = entry['arxiv:journal_ref']
    const journalRef =
      typeof journalNode === 'object' && journalNode !== null
        ? String((journalNode as Record<string, unknown>)['#text'] ?? '')
        : String(journalNode ?? '')

    const venueInfo = extractVenueFromText(commentText, journalRef)
    const canonicalArxiv = idUrl.replace(/^http:\/\//i, 'https://')

    const item: RawFetchedItem = {
      externalId: idUrl,
      url: canonicalArxiv,
      title: `[Paper] ${title}`,
      author: authorNames || null,
      snippet: stripHtmlToSnippet(rawSummary, SNIPPET_MAX_CHARS),
      publishedAt: safeIsoDate(entry.published ?? entry.updated),
      rawMeta: venueInfo
        ? {
            signalKind: 'peer_review',
            venue: venueInfo.venue,
            peerReviewTier: venueInfo.tier,
            arxivComment: commentText.slice(0, ARXIV_COMMENT_MAX_CHARS),
            arxivAbstract: rawSummary,
          }
        : {
            signalKind: 'unvetted_preprint',
            arxivComment: commentText
              ? commentText.slice(0, ARXIV_COMMENT_MAX_CHARS)
              : null,
            arxivAbstract: rawSummary,
          },
    }

    if (venueInfo) {
      acceptedItems.push(item)
    } else {
      preprintItems.push(item)
    }
  }

  // In vetted mode, return all peer-reviewed venue-accepted papers first; only include
  // a small fallback of unvetted preprints when fewer than the target count match.
  const fallbackPreprintCap = Math.max(
    0,
    ARXIV_FALLBACK_PREPRINT_TARGET - acceptedItems.length
  )
  const items = isVettedMode
    ? [...acceptedItems, ...preprintItems.slice(0, fallbackPreprintCap)]
    : [...acceptedItems, ...preprintItems]

  return { items }
}

export async function fetchFromConnector(
  source: Source
): Promise<FetchSourceResponse> {
  switch (source.connectorType) {
    case 'rss':
      return fetchRssSource(source)
    case 'hackernews':
      return fetchHackerNewsSource(source)
    case 'lobsters':
      return fetchLobstersSource(source)
    case 'reddit':
      return fetchRedditSource(source)
    case 'github':
      return fetchGitHubSource(source)
    case 'bluesky':
      return fetchBlueskySource(source)
    case 'arxiv':
      return fetchArxivSource(source)
  }
}
