import { XMLParser } from 'fast-xml-parser'
import type { Topic } from '../../shared/types.ts'
import {
  cleanHttpFetch,
  type RawFetchedItem,
  safeIsoDate,
  stripHtmlToSnippet,
} from '../connectors/types.ts'
import type { AppDatabase } from '../db/database.ts'
import { ingestSourceItems } from './clusterer.ts'
import { recomputeAllClusterScores } from './ranker.ts'

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  trimValues: true,
})

// Tracks rolling archive pagination depth per topic key so every "dig deeper" call fetches fresh older/deeper pages
const deepPageCursor = new Map<string, number>()

export async function digDeeperForStream(
  appDb: AppDatabase,
  opts: { topicId?: string } = {}
): Promise<{ fetchedItems: number; pageUsed: number }> {
  const allEnabled = appDb.listTopics().filter((t) => t.enabled)
  const targetTopics: Topic[] = opts.topicId
    ? allEnabled.filter((t) => t.id === opts.topicId)
    : allEnabled

  const cursorKey = opts.topicId || '__all__'
  const page = deepPageCursor.get(cursorKey) ?? 1
  deepPageCursor.set(cursorKey, page + 1)

  // Ensure we have clean virtual/existing sources to attribute deep-fetched items to
  const sources = appDb.listSources()
  const hnSource =
    sources.find((s) => s.connectorType === 'hackernews') ??
    appDb.upsertSource({
      connectorType: 'hackernews',
      name: 'Hacker News (Archive)',
      urlOrQuery: 'top',
      siteUrl: 'https://news.ycombinator.com',
      status: 'active',
    })

  const arxivSource =
    sources.find((s) => s.connectorType === 'arxiv') ??
    appDb.upsertSource({
      connectorType: 'arxiv',
      name: 'ArXiv Research Archive',
      urlOrQuery: 'cs.AI,cs.CL',
      siteUrl: 'https://arxiv.org',
      status: 'trial',
    })

  const queries =
    targetTopics.length > 0
      ? targetTopics.slice(0, 3).map((t) => ({
          topic: t,
          phrase: t.name.replace(/[^\w\s-]/g, '').trim(),
          terms:
            t.keywords.length > 0
              ? t.keywords.slice(0, 3).join(' ')
              : t.name.replace(/[^\w\s-]/g, '').trim(),
        }))
      : [{ topic: null, phrase: 'software engineering systems ai', terms: 'ai systems' }]

  const hnItems: RawFetchedItem[] = []
  const arxivItems: RawFetchedItem[] = []

  // Fetch deeper pages from HN Algolia & ArXiv in parallel!
  await Promise.all([
    ...queries.map(async (q) => {
      try {
        // Alternate between phrase search and broader keyword search as page grows
        const queryStr = page % 2 === 1 ? q.phrase : q.terms
        const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(
          queryStr
        )}&tags=story&numericFilters=points>5&hitsPerPage=25&page=${page}`
        const res = await cleanHttpFetch(url, {
          accept: 'application/json',
          timeoutMs: 8000,
        })
        if (!res.ok) return
        const data = (await res.json()) as {
          hits?: Array<Record<string, unknown>>
        }
        for (const hit of data.hits ?? []) {
          const objectId = String(hit.objectID ?? '')
          const title = stripHtmlToSnippet(hit.title ?? '', 220)
          if (!objectId || !title) continue
          const commentsUrl = `https://news.ycombinator.com/item?id=${objectId}`
          hnItems.push({
            externalId: `hn-${objectId}`,
            url: hit.url ? String(hit.url) : commentsUrl,
            title,
            author: hit.author ? String(hit.author) : null,
            snippet: hit.story_text ? stripHtmlToSnippet(hit.story_text) : '',
            publishedAt: safeIsoDate(hit.created_at),
            commentsUrl,
            scorePoints: Number(hit.points ?? 0),
            commentCount: Number(hit.num_comments ?? 0),
            rawMeta: { hnId: objectId, deepPage: page },
          })
        }
      } catch {
        // ignore transient errors
      }
    }),
    ...queries.slice(0, 2).map(async (q) => {
      try {
        const start = page * 15
        const terms = q.terms
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 3)
          .map((t) => `all:${encodeURIComponent(t)}`)
        if (terms.length === 0) return
        const searchQ = terms.join('+AND+')
        const url = `https://export.arxiv.org/api/query?search_query=${searchQ}&sortBy=submittedDate&sortOrder=descending&start=${start}&max_results=15`
        const res = await cleanHttpFetch(url, {
          accept: 'application/atom+xml',
          timeoutMs: 9000,
        })
        if (!res.ok) return
        const xml = await res.text()
        const parsed = xmlParser.parse(xml) as {
          feed?: { entry?: Record<string, unknown> | Array<Record<string, unknown>> }
        }
        const rawEntries = parsed.feed?.entry
          ? Array.isArray(parsed.feed.entry)
            ? parsed.feed.entry
            : [parsed.feed.entry]
          : []

        for (const entry of rawEntries) {
          const idUrl = String(entry.id ?? '').trim()
          const title = stripHtmlToSnippet(entry.title ?? '', 240)
          if (!idUrl || !title) continue
          arxivItems.push({
            externalId: idUrl,
            url: idUrl.replace(/^http:\/\//i, 'https://'),
            title: `[Paper] ${title}`,
            snippet: stripHtmlToSnippet(entry.summary ?? '', 340),
            publishedAt: safeIsoDate(entry.published ?? entry.updated),
          })
        }
      } catch {
        // ignore transient ArXiv timeouts
      }
    }),
  ])

  let fetchedItems = 0
  if (hnItems.length > 0) {
    const ing = ingestSourceItems(appDb, hnSource, hnItems, { staged: false })
    fetchedItems += ing.insertedItems
  }
  if (arxivItems.length > 0) {
    const ing = ingestSourceItems(appDb, arxivSource, arxivItems, {
      staged: false,
    })
    fetchedItems += ing.insertedItems
  }

  if (fetchedItems > 0) {
    await recomputeAllClusterScores(appDb)
  }

  return { fetchedItems, pageUsed: page }
}
