import { XMLParser } from 'fast-xml-parser'
import type { Source } from '../../shared/types.ts'
import { fetchRssSource, parseFeedPayload } from './rss.ts'
import {
  cleanHttpFetch,
  type FetchSourceResponse,
  type RawFetchedItem,
  safeIsoDate,
  stripHtmlToSnippet,
} from './types.ts'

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

  // 1a. High-signal research discussions (exact title/URL match, no typo drift, >=25 points, 180-day window)
  if (/^hn-research:/i.test(q)) {
    const rawExpr = q.replace(/^hn-research:/i, '').trim()
    const subQueries = rawExpr
      .split('||')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 3)
    const minUnix = Math.floor((Date.now() - 180 * 24 * 3600 * 1000) / 1000)

    const hitsById = new Map<string, Record<string, unknown>>()
    await Promise.all(
      subQueries.map(async (subQ) => {
        try {
          const endpoint = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(
            subQ
          )}&restrictSearchableAttributes=title,url&typoTolerance=false&tags=story&numericFilters=created_at_i>${minUnix},points>=25&hitsPerPage=15`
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
          Number(b.num_comments ?? 0) * 1.2 -
          (Number(a.points ?? 0) + Number(a.num_comments ?? 0) * 1.2)
      )
      .slice(0, 20)

    const items: RawFetchedItem[] = []
    for (const hit of rankedHits) {
      const objectId = String(hit.objectID ?? '')
      const title = stripHtmlToSnippet(hit.title ?? '', 220)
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
        snippet: storyText || `Hacker News discussion · ${pts} pts · ${cmts} comments`,
        publishedAt: safeIsoDate(hit.created_at),
        commentsUrl,
        scorePoints: pts,
        commentCount: cmts,
        rawMeta: { hnId: objectId, researchDiscussion: true },
      })
    }

    return { items }
  }

  let endpoint: string

  if (q === 'top' || q === 'front_page') {
    endpoint =
      'https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=35'
  } else if (q === 'best') {
    endpoint =
      'https://hn.algolia.com/api/v1/search?tags=story&numericFilters=points>120&hitsPerPage=35'
  } else {
    const rawSearch = q.replace(/^search:/i, '').trim()
    const minUnix = Math.floor((Date.now() - 30 * 24 * 3600 * 1000) / 1000)
    // Algolia ignores literal "OR" and treats space-separated words as strict AND.
    // Convert "primary anchor1 OR anchor2" or "term1 OR term2" cleanly using optionalWords.
    if (/\s+OR\s+/i.test(rawSearch)) {
      const parts = rawSearch
        .split(/\s+OR\s+/i)
        .map((s) => s.trim())
        .filter(Boolean)
      const firstWords = parts[0]?.split(/\s+/).filter(Boolean) ?? []
      const optionalList = parts.flatMap((p) =>
        p.replace(/"/g, '').split(/\s+/).filter(Boolean)
      )
      const cleanQuery = parts.join(' ')
      const optionalParam =
        firstWords.length > 1
          ? optionalList.slice(1).join(',')
          : optionalList.join(',')
      endpoint = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(
        cleanQuery
      )}&optionalWords=${encodeURIComponent(
        optionalParam
      )}&typoTolerance=false&tags=story&numericFilters=created_at_i>${minUnix},points>5&hitsPerPage=25`
    } else {
      endpoint = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(
        rawSearch
      )}&typoTolerance=false&tags=story&numericFilters=created_at_i>${minUnix},points>5&hitsPerPage=25`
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
    const title = stripHtmlToSnippet(hit.title ?? '', 220)
    if (!objectId || !title) continue

    const commentsUrl = `https://news.ycombinator.com/item?id=${objectId}`
    const url = hit.url ? String(hit.url) : commentsUrl

    items.push({
      externalId: `hn-${objectId}`,
      url,
      title,
      author: hit.author ? String(hit.author) : null,
      snippet: hit.story_text ? stripHtmlToSnippet(hit.story_text) : '',
      publishedAt: safeIsoDate(hit.created_at),
      commentsUrl,
      scorePoints: Number(hit.points ?? 0),
      commentCount: Number(hit.num_comments ?? 0),
      rawMeta: { hnId: objectId },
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
    const tag = q.slice(4).trim()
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

  for (const s of stories.slice(0, 35)) {
    const shortId = String(s.short_id ?? '')
    const title = stripHtmlToSnippet(s.title ?? '', 220)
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
  const jsonUrl = `https://www.reddit.com/${subPath}/hot.json?limit=25&raw_json=1`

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
      const title = stripHtmlToSnippet(post.title ?? '', 220)
      if (!id || !title) continue

      const permalink = `https://www.reddit.com${String(post.permalink ?? '')}`
      const isSelf = Boolean(post.is_self)
      const externalUrl =
        !isSelf && post.url ? String(post.url) : permalink

      items.push({
        externalId: `t3_${id}`,
        url: externalUrl,
        title,
        author: post.author ? `u/${String(post.author)}` : null,
        snippet: stripHtmlToSnippet(post.selftext ?? '', 340),
        publishedAt: Number.isFinite(Number(post.created_utc)) && Number(post.created_utc) > 0
          ? safeIsoDate(new Date(Number(post.created_utc) * 1000).toISOString())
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
  const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 3600 * 1000)
    .toISOString()
    .slice(0, 10)
  const effectiveQuery = rawQuery.replace(
    /pushed:>7d/gi,
    `created:>${fourteenDaysAgo}`
  )

  const endpoint = `https://api.github.com/search/repositories?q=${encodeURIComponent(
    effectiveQuery
  )}&sort=stars&order=desc&per_page=15`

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

    const desc = stripHtmlToSnippet(repo.description ?? '', 260)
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
      scorePoints: Math.min(350, Math.round(Math.sqrt(stars) * 6)),
      commentCount: Number(repo.open_issues_count ?? 0),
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
        .slice(7)
        .split(',')
        .map((s) => s.trim().replace(/^@/, ''))
        .filter(Boolean)
    : raw.includes('.') && !raw.includes(' ')
    ? [raw.replace(/^@/, '')]
    : ['simonwillison.net', 'jvns.ca', 'mitchellh.com']

  const allPosts: Array<Record<string, unknown>> = []
  const actorResults = await Promise.allSettled(
    actors.slice(0, 5).map(async (actor) => {
      const endpoint = `https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(
        actor
      )}&filter=posts_no_replies&limit=10`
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
    const text = stripHtmlToSnippet(record.text ?? '', 300)
    const rkey = uri.split('/').pop() ?? ''
    if (!handle || !rkey || !text) continue

    const postPermalink = `https://bsky.app/profile/${handle}/post/${rkey}`

    let externalUrl = postPermalink
    let title =
      text.length > 120 ? `${text.slice(0, 117).trimEnd()}…` : text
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
      if (ext.title && String(ext.title).trim().length > 8) {
        title = stripHtmlToSnippet(ext.title, 200)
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

const TOP_RESEARCH_ORG_RE =
  /\b(google|deepmind|anthropic|openai|meta|fair|stanford|mit|berkeley|bair|cmu|carnegie mellon|harvard|eth zurich|oxford|cambridge|cohere|nvidia|microsoft|sakana|prime intellect|bytedance|tsinghua|alibaba|qwen|deepseek|allenai|allen institute|princeton|cornell|nyu|epfl|technion|max planck|duke|unc|university of north carolina|mila|apple|hugging face|mistral|xai)\b/i

interface HfPaperRecord {
  title?: string
  summary?: string
  publishedAt?: string
  numComments?: number
  paper?: {
    id?: string
    title?: string
    summary?: string
    ai_summary?: string
    publishedAt?: string
    upvotes?: number
    githubStars?: number
    githubRepo?: string
    organization?: { name?: string; fullname?: string }
    authors?: Array<{ name?: string }>
  }
}

function formatHfPaperItem(row: HfPaperRecord): {
  item: RawFetchedItem
  qualityScore: number
  passesGate: boolean
} | null {
  const paper = row.paper
  const arxivId = String(paper?.id ?? '').trim()
  const rawTitle = stripHtmlToSnippet(paper?.title ?? row.title ?? '', 240)
  if (!arxivId || !rawTitle) return null

  const upvotes = Number(paper?.upvotes ?? 0)
  const githubStars = Number(paper?.githubStars ?? 0)
  const numComments = Number(row.numComments ?? 0)
  const orgName = String(
    paper?.organization?.fullname || paper?.organization?.name || ''
  ).trim()
  const isTopOrg = Boolean(orgName && TOP_RESEARCH_ORG_RE.test(orgName))

  const publishedAt = safeIsoDate(row.publishedAt ?? paper?.publishedAt)
  const ageDays = Math.max(
    0,
    (Date.now() - new Date(publishedAt).getTime()) / (24 * 3600 * 1000)
  )

  const passesGate =
    upvotes >= 3 || githubStars >= 25 || numComments >= 2 || isTopOrg

  // Composite peer-vetted quality score (upvotes + GitHub stars + lab/university prestige + recency nudge)
  const qualityScore =
    upvotes * 3 +
    Math.log1p(githubStars) * 6 +
    numComments * 4 +
    (isTopOrg ? 18 : 0) +
    Math.max(0, 14 - ageDays * 0.08)

  const badges: string[] = []
  if (orgName) badges.push(orgName)
  if (upvotes > 0) badges.push(`${upvotes}↑`)
  if (githubStars >= 10) {
    badges.push(
      githubStars >= 1000
        ? `${(githubStars / 1000).toFixed(1)}k★`
        : `${githubStars}★`
    )
  }

  const authors = (paper?.authors ?? [])
    .map((a) => String(a.name ?? '').trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(', ')
  const rawSummary = stripHtmlToSnippet(
    paper?.ai_summary || paper?.summary || row.summary || '',
    380
  )
  const badgePrefix = badges.length > 0 ? `[${badges.join(' · ')}] ` : ''
  const effectivePoints = Math.round(
    upvotes + Math.log1p(githubStars) * 6 + (isTopOrg ? 12 : 0)
  )

  return {
    item: {
      externalId: `hf-paper-${arxivId}`,
      url: `https://arxiv.org/abs/${arxivId}`,
      title: rawTitle.startsWith('[Paper]') ? rawTitle : `[Paper] ${rawTitle}`,
      author: orgName ? (authors ? `${orgName} (${authors})` : orgName) : authors || null,
      snippet: `${badgePrefix}${rawSummary}`.trim(),
      publishedAt,
      commentsUrl: `https://huggingface.co/papers/${arxivId}`,
      scorePoints: effectivePoints,
      commentCount: numComments,
      rawMeta: {
        arxivId,
        hfUpvotes: upvotes,
        githubStars,
        orgName: orgName || null,
        vettedPaper: true,
      },
    },
    qualityScore,
    passesGate,
  }
}

// 6. ArXiv Clean CDN RSS + Structured Atom API + Peer-Vetted Hugging Face Papers
export async function fetchArxivSource(
  source: Source
): Promise<FetchSourceResponse> {
  const q = source.urlOrQuery.trim()

  // 6a. Peer-vetted Hugging Face Papers Search (hf:search:<q1>||<q2>||<q3>)
  if (q.startsWith('hf:search:')) {
    const rawExpr = q.slice('hf:search:'.length).trim()
    const subQueries = rawExpr
      .split('||')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 3)
    const maxAgeMs = 270 * 24 * 3600 * 1000
    const nowMs = Date.now()
    const byId = new Map<
      string,
      { item: RawFetchedItem; qualityScore: number }
    >()

    await Promise.all(
      subQueries.map(async (subQ) => {
        try {
          const res = await cleanHttpFetch(
            `https://huggingface.co/api/papers/search?q=${encodeURIComponent(
              subQ
            )}`,
            { accept: 'application/json', timeoutMs: 12000 }
          )
          if (!res.ok) return
          const rows = (await res.json()) as HfPaperRecord[]
          for (const row of Array.isArray(rows) ? rows : []) {
            const pubStr = row.publishedAt ?? row.paper?.publishedAt
            if (pubStr) {
              const pubMs = new Date(pubStr).getTime()
              if (!Number.isNaN(pubMs) && nowMs - pubMs > maxAgeMs) continue
            }
            const formatted = formatHfPaperItem(row)
            if (!formatted || !formatted.passesGate) continue
            const prev = byId.get(formatted.item.externalId)
            if (!prev || formatted.qualityScore > prev.qualityScore) {
              byId.set(formatted.item.externalId, {
                item: formatted.item,
                qualityScore: formatted.qualityScore,
              })
            }
          }
        } catch {
          // ignore individual sub-query failure if others succeed
        }
      })
    )

    const items = Array.from(byId.values())
      .sort((a, b) => b.qualityScore - a.qualityScore)
      .slice(0, 18)
      .map((e) => e.item)

    return { items }
  }

  // 6b. Curated Hugging Face Daily Papers (quality-filtered to skip 0-upvote daily noise)
  if (q === 'hf:daily' || q.startsWith('hf:')) {
    const res = await cleanHttpFetch(
      'https://huggingface.co/api/daily_papers?limit=40',
      {
        accept: 'application/json',
        timeoutMs: 12000,
      }
    )
    if (!res.ok) throw new Error(`HF Daily Papers HTTP ${res.status}`)

    const rows = (await res.json()) as HfPaperRecord[]
    const scored: Array<{ item: RawFetchedItem; qualityScore: number }> = []

    for (const row of Array.isArray(rows) ? rows : []) {
      const upvotes = Number(row.paper?.upvotes ?? 0)
      const githubStars = Number(row.paper?.githubStars ?? 0)
      const orgName = String(
        row.paper?.organization?.fullname || row.paper?.organization?.name || ''
      )
      const isTopOrg = Boolean(orgName && TOP_RESEARCH_ORG_RE.test(orgName))
      // Daily papers firehose: require meaningful community traction (>=8 upvotes, >=30 stars, or >=3 upvotes from a top lab)
      if (upvotes < 8 && githubStars < 30 && !(upvotes >= 3 && isTopOrg)) {
        continue
      }
      const formatted = formatHfPaperItem(row)
      if (formatted) {
        scored.push({
          item: formatted.item,
          qualityScore: formatted.qualityScore,
        })
      }
    }

    const items = scored
      .sort((a, b) => b.qualityScore - a.qualityScore)
      .slice(0, 20)
      .map((e) => e.item)

    return { items }
  }

  // 6b. Only use fast rss.arxiv.org CDN when the query is a pure category list (e.g. "cs.LG,cs.AI,cs.CL").
  // Structured boolean queries like "(cat:cs.LG OR cat:cs.AI) AND all:generalization" MUST use export.arxiv.org API!
  const isPureCategoryList =
    /^(?:cat:)?[a-z\-]+\.[A-Z]{2}(?:\s*,\s*(?:cat:)?[a-z\-]+\.[A-Z]{2})*$/.test(q)

  if (isPureCategoryList) {
    const catMatches = Array.from(
      q.matchAll(/\b([a-z\-]+\.[A-Z]{2})\b/g),
      (m) => m[1]
    )
    const combined: RawFetchedItem[] = []
    const catResults = await Promise.allSettled(
      catMatches.slice(0, 3).map(async (cat) => {
        const rssUrl = `https://rss.arxiv.org/rss/${cat}`
        const res = await cleanHttpFetch(rssUrl, { timeoutMs: 10000 })
        if (!res.ok) return
        const xml = await res.text()
        const parsed = parseFeedPayload(xml, rssUrl)
        for (const item of parsed.items.slice(0, 25)) {
          combined.push({
            ...item,
            title: item.title.startsWith('[Paper]')
              ? item.title
              : `[Paper] ${item.title}`,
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

  // 6c. Structured ArXiv Atom Search API sorted newest-first
  const endpoint = `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(
    q
  )}&sortBy=submittedDate&sortOrder=descending&max_results=25`

  const res = await cleanHttpFetch(endpoint, {
    accept: 'application/atom+xml',
    timeoutMs: 12000,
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

  const items: RawFetchedItem[] = []

  for (const entry of rawEntries) {
    const idUrl = String(entry.id ?? '').trim()
    const title = stripHtmlToSnippet(entry.title ?? '', 240)
    if (!idUrl || !title) continue

    const authorsRaw = entry.author
      ? Array.isArray(entry.author)
        ? entry.author
        : [entry.author]
      : []
    const authorNames = authorsRaw
      .map((a) => String((a as Record<string, unknown>).name ?? ''))
      .filter(Boolean)
      .slice(0, 3)
      .join(', ')

    items.push({
      externalId: idUrl,
      url: idUrl.replace(/^http:\/\//i, 'https://'),
      title: `[Paper] ${title}`,
      author: authorNames || null,
      snippet: stripHtmlToSnippet(entry.summary ?? '', 380),
      publishedAt: safeIsoDate(entry.published ?? entry.updated),
    })
  }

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
