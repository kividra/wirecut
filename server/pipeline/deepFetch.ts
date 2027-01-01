import { XMLParser } from 'fast-xml-parser'
import {
  HN_SEARCH_MIN_POINTS,
  MS_PER_DAY,
  SNIPPET_MAX_CHARS,
  TITLE_MAX_CHARS,
} from '../../shared/constants.ts'
import type { Topic } from '../../shared/types.ts'
import { isPureArxivCategoryList } from '../connectors/community.ts'
import {
  cleanHttpFetch,
  type RawFetchedItem,
  safeIsoDate,
  stripHtmlToSnippet,
} from '../connectors/types.ts'
import type { AppDatabase } from '../db/database.ts'
import { ingestSourceItems } from './clusterer.ts'
import { scheduleRecomputeClusterScores } from './ranker.ts'
import { compileTopicIntent } from './topicCompiler.ts'

const MAX_DEEP_TOPICS = 3
const MAX_DEEP_ARXIV_TOPICS = 2
const MAX_FACET_TERMS = 2
const MAX_FALLBACK_KEYWORDS = 3
const MAX_ARXIV_TERMS = 3
const HN_DEEP_LOOKBACK_DAYS = 45
const HN_DEEP_HITS_PER_PAGE = 25
const HN_DEEP_TIMEOUT_MS = 8000
const ARXIV_PAGE_SIZE = 15
const ARXIV_DEEP_TIMEOUT_MS = 9000
const DEEP_PAGE_CURSOR_MAX = 10

export function normalizeDeepArxivQuery(rawQuery: string): string {
  const stripped = rawQuery.replace(/^arxiv-vetted:/i, '').trim()
  if (!stripped) return ''
  if (isPureArxivCategoryList(stripped)) {
    const cats = stripped
      .split(',')
      .map((part) => part.trim().replace(/^cat:/i, '').trim())
      .filter(Boolean)
      .map((cat) => `cat:${cat}`)
    if (cats.length > 0) return cats.join(' OR ')
  }
  return stripped
}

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
  opts: { topicId?: string; connectorType?: string } = {}
): Promise<{ fetchedItems: number; pageUsed: number }> {
  const allEnabled = appDb.listTopics().filter((t) => t.enabled)
  const targetTopics: Topic[] = opts.topicId
    ? allEnabled.filter((t) => t.id === opts.topicId)
    : allEnabled

  const cursorKey = `${opts.topicId || '__all__'}|${opts.connectorType || '__any__'}`
  const page = deepPageCursor.get(cursorKey) ?? 1
  if (targetTopics.length === 0) {
    return { fetchedItems: 0, pageUsed: page }
  }

  const primaryTopic = targetTopics[0]
  const primaryCompiled = compileTopicIntent(primaryTopic)
  const cleanPrimaryPhrase =
    primaryCompiled.facets[0]?.canonical ??
    primaryTopic.name.replace(/[^\w\s-]/g, '').trim()

  const allSources = appDb.listSources()
  const activeSources = allSources.filter((s) => s.status !== 'muted')

  const wantHn = !opts.connectorType || opts.connectorType === 'hackernews'
  const existingHn =
    activeSources.find(
      (s) => s.connectorType === 'hackernews' && s.topicId === primaryTopic.id
    ) ?? activeSources.find((s) => s.connectorType === 'hackernews')
  const hasMutedOnlyHn =
    !existingHn && allSources.some((s) => s.connectorType === 'hackernews')
  const hnSource =
    wantHn && !hasMutedOnlyHn
      ? existingHn ??
        appDb.upsertSource({
          connectorType: 'hackernews',
          name: `HN Search: ${primaryTopic.name}`,
          urlOrQuery: `search:${cleanPrimaryPhrase || primaryTopic.name}`,
          siteUrl: `https://hn.algolia.com/?q=${encodeURIComponent(
            cleanPrimaryPhrase || primaryTopic.name
          )}`,
          topicId: primaryTopic.id,
          status: 'trial',
        })
      : null

  const anyTopicWantsPapers = targetTopics.some((t) => {
    const compiled = compileTopicIntent(t)
    return (
      compiled.intent === 'research' &&
      compiled.contentMix.enabledKinds.includes('paper')
    )
  })
  const existingArxiv =
    activeSources.find(
      (s) => s.connectorType === 'arxiv' && s.topicId === primaryTopic.id
    ) ?? activeSources.find((s) => s.connectorType === 'arxiv')
  const hasMutedOnlyArxiv =
    !existingArxiv && allSources.some((s) => s.connectorType === 'arxiv')
  const wantArxiv =
    opts.connectorType === 'arxiv' ||
    (!opts.connectorType && (Boolean(existingArxiv) || anyTopicWantsPapers))
  const arxivSource =
    wantArxiv && !hasMutedOnlyArxiv
      ? existingArxiv ??
        appDb.upsertSource({
          connectorType: 'arxiv',
          name: `ArXiv Search: ${primaryTopic.name}`,
          urlOrQuery: `all:"${cleanPrimaryPhrase || primaryTopic.name}"`,
          siteUrl: `https://arxiv.org/search/?query=${encodeURIComponent(
            cleanPrimaryPhrase || primaryTopic.name
          )}&searchtype=all`,
          topicId: primaryTopic.id,
          status: 'trial',
        })
      : null

  if (!hnSource && !arxivSource) {
    return { fetchedItems: 0, pageUsed: page }
  }

  const queries = targetTopics.slice(0, MAX_DEEP_TOPICS).map((t) => {
    const compiled = compileTopicIntent(t)
    const activeFacet =
      compiled.facets.length > 0
        ? compiled.facets[(page - 1) % compiled.facets.length]
        : null
    const arxivSpec = compiled.synthesizedSources.find(
      (s) => s.connectorType === 'arxiv'
    )
    const fallbackPhrase = t.name.replace(/[^\w\s-]/g, '').trim()
    return {
      topic: t,
      phrase: activeFacet?.canonical ?? fallbackPhrase,
      terms:
        activeFacet?.expandedTerms.slice(0, MAX_FACET_TERMS).join(' ') ??
        (t.keywords.length > 0
          ? t.keywords.slice(0, MAX_FALLBACK_KEYWORDS).join(' ')
          : fallbackPhrase),
      arxivQuery: arxivSpec?.urlOrQuery
        ? normalizeDeepArxivQuery(arxivSpec.urlOrQuery)
        : null,
    }
  })

  const hnItems: RawFetchedItem[] = []
  const arxivItems: RawFetchedItem[] = []
  const minHnUnix = Math.floor(
    (Date.now() - HN_DEEP_LOOKBACK_DAYS * MS_PER_DAY) / 1000
  )

  // Fetch deeper pages from HN Algolia & ArXiv in parallel!
  await Promise.all([
    ...(hnSource
      ? queries.map(async (q) => {
          try {
            const queryStr = page % 2 === 1 ? q.phrase : q.terms
            const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(
              queryStr
            )}&tags=story&numericFilters=created_at_i>${minHnUnix},points>${HN_SEARCH_MIN_POINTS}&hitsPerPage=${HN_DEEP_HITS_PER_PAGE}&page=${page}`
            const res = await cleanHttpFetch(url, {
              accept: 'application/json',
              timeoutMs: HN_DEEP_TIMEOUT_MS,
            })
            if (!res.ok) return
            const data = (await res.json()) as {
              hits?: Array<Record<string, unknown>>
            }
            for (const hit of data.hits ?? []) {
              const objectId = String(hit.objectID ?? '')
              const title = stripHtmlToSnippet(hit.title ?? '', TITLE_MAX_CHARS)
              if (!objectId || !title) continue
              const commentsUrl = `https://news.ycombinator.com/item?id=${objectId}`
              hnItems.push({
                externalId: `hn-${objectId}`,
                url:
                  typeof hit.url === 'string' && /^https?:\/\//i.test(hit.url)
                    ? hit.url
                    : commentsUrl,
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
        })
      : []),
    ...(arxivSource
      ? queries.slice(0, MAX_DEEP_ARXIV_TOPICS).map(async (q) => {
          try {
            const start = page * ARXIV_PAGE_SIZE
            let searchQ = q.arxivQuery ? encodeURIComponent(q.arxivQuery) : ''
            if (!searchQ) {
              const terms = q.terms
                .split(/\s+/)
                .filter(Boolean)
                .slice(0, MAX_ARXIV_TERMS)
                .map((t) => `all:${encodeURIComponent(t)}`)
              if (terms.length === 0) return
              searchQ = terms.join('+AND+')
            }
            const url = `https://export.arxiv.org/api/query?search_query=${searchQ}&sortBy=submittedDate&sortOrder=descending&start=${start}&max_results=${ARXIV_PAGE_SIZE}`
            const res = await cleanHttpFetch(url, {
              accept: 'application/atom+xml',
              timeoutMs: ARXIV_DEEP_TIMEOUT_MS,
            })
            if (!res.ok) return
            const xml = await res.text()
            const parsed = xmlParser.parse(xml) as {
              feed?: {
                entry?: Record<string, unknown> | Array<Record<string, unknown>>
              }
            }
            const rawEntries = parsed.feed?.entry
              ? Array.isArray(parsed.feed.entry)
                ? parsed.feed.entry
                : [parsed.feed.entry]
              : []

            for (const entry of rawEntries) {
              const idUrl = String(entry.id ?? '').trim()
              const title = stripHtmlToSnippet(entry.title ?? '', TITLE_MAX_CHARS)
              if (!idUrl || !title) continue
              arxivItems.push({
                externalId: idUrl,
                url: idUrl.replace(/^http:\/\//i, 'https://'),
                title: `[Paper] ${title}`,
                snippet: stripHtmlToSnippet(
                  entry.summary ?? '',
                  SNIPPET_MAX_CHARS
                ),
                publishedAt: safeIsoDate(entry.published ?? entry.updated),
              })
            }
          } catch {
            // ignore transient ArXiv timeouts
          }
        })
      : []),
  ])

  let fetchedItems = 0
  if (hnSource && hnItems.length > 0) {
    const ing = ingestSourceItems(appDb, hnSource, hnItems, { staged: false })
    fetchedItems += ing.insertedItems
  }
  if (arxivSource && arxivItems.length > 0) {
    const ing = ingestSourceItems(appDb, arxivSource, arxivItems, {
      staged: false,
    })
    fetchedItems += ing.insertedItems
  }

  if (hnItems.length === 0 && arxivItems.length === 0) {
    deepPageCursor.set(cursorKey, 1)
  } else {
    deepPageCursor.set(
      cursorKey,
      page >= DEEP_PAGE_CURSOR_MAX ? 1 : page + 1
    )
  }

  if (fetchedItems > 0) {
    await scheduleRecomputeClusterScores(appDb)
  }

  return { fetchedItems, pageUsed: page }
}
