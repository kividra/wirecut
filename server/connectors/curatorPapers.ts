import { XMLParser } from 'fast-xml-parser'
import { parseHTML } from 'linkedom'
import { extractVenueFromText } from './community.ts'
import {
  cleanHttpFetch,
  type RawFetchedItem,
  safeIsoDate,
  stripHtmlToSnippet,
} from './types.ts'

export interface CuratorPublicationMeta {
  name: string
  host: string
}

const CURATOR_HOST_MAP: Record<string, string> = {
  'nlp.elvissaravia.com': 'DAIR.AI',
  'www.turingpost.com': 'Turing Post',
  'turingpost.com': 'Turing Post',
  'mail.bycloud.ai': 'The AI Timeline',
  'www.interconnects.ai': 'Interconnects',
  'interconnects.ai': 'Interconnects',
  'magazine.sebastianraschka.com': 'Ahead of AI',
  'importai.substack.com': 'Import AI',
  'lilianweng.github.io': 'Lil’Log',
  'bair.berkeley.edu': 'BAIR Blog',
  'metr.org': 'METR',
  'epoch.ai': 'Epoch AI',
  'thegradient.pub': 'The Gradient',
}

export function getCuratorPublicationName(
  feedOrSiteUrl: string
): string | null {
  try {
    const host = new URL(feedOrSiteUrl).hostname.toLowerCase()
    return CURATOR_HOST_MAP[host] ?? null
  } catch {
    return null
  }
}

export interface CitedPaperCandidate {
  arxivId: string
  curatorName: string
  curatorIssueTitle: string
  curatorIssueUrl: string
  curatorIssuePublishedAt: string
  curatorExcerpt: string
}

const ARXIV_LINK_PATTERNS: RegExp[] = [
  /arxiv\.org\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5})(?:v\d+)?/i,
  /huggingface\.co\/papers\/(\d{4}\.\d{4,5})(?:v\d+)?/i,
  /alphaxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5})(?:v\d+)?/i,
  /academy\.dair\.ai\/papers\/[a-z0-9-]+-(\d{4}\.\d{4,5})(?:$|[/?#])/i,
]

export function extractArxivIdFromHref(href: string): string | null {
  if (!href) return null
  for (const re of ARXIV_LINK_PATTERNS) {
    const m = href.match(re)
    if (m?.[1]) return m[1]
  }
  return null
}

const BOILERPLATE_BLOCK_RE =
  /^(?:message from the editor|subscribe|sign up|get started|share this|sponsored|advertisement|upgrade to paid|support us|follow us|join our|read more at|check out our|view in browser|unsubscribe|thanks for reading)/i

function cleanBreakdownText(parts: string[], maxLen = 780): string {
  const seen = new Set<string>()
  const cleaned: string[] = []
  for (const raw of parts) {
    const text = stripHtmlToSnippet(raw, 480)
      .replace(/\s*\|\s*(?:Paper|Tweet|Code|GitHub|Project|Blog|Demo|Read Full Paper)\b.*$/i, '')
      .replace(/\b(?:Paper|Read Full Paper|Read the paper)\s*\|\s*Tweet\b/gi, '')
      .trim()
    if (text.length < 28) continue
    if (BOILERPLATE_BLOCK_RE.test(text)) continue
    if (/^(?:https?:\/\/|paper$|tweet$|code$|github$)/i.test(text)) continue
    const key = text.slice(0, 60).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    cleaned.push(text)
  }
  const joined = cleaned.join(' ')
  if (joined.length <= maxLen) return joined
  return `${joined.slice(0, maxLen - 1).trimEnd()}…`
}

/**
 * Extracts cited ArXiv papers along with the curator's surrounding editorial
 * breakdown from a newsletter/blog issue's full HTML body.
 */
export function extractCitedPapersFromIssueHtml(input: {
  html: string
  curatorName: string
  issueTitle: string
  issueUrl: string
  issuePublishedAt: string
}): CitedPaperCandidate[] {
  const { html, curatorName, issueTitle, issueUrl, issuePublishedAt } = input
  if (!html || html.length < 120) return []

  const results = new Map<string, CitedPaperCandidate>()

  try {
    const { document } = parseHTML(`<div>${html}</div>`)
    const root = document.querySelector('div')
    if (!root) return []

    // Linearize meaningful structural blocks PLUS standalone paper CTA links (e.g. Beehiiv <td><a href="...">Read Full Paper</a></td>)
    const rawNodes = Array.from(
      root.querySelectorAll('h1, h2, h3, h4, p, li, blockquote, a[href]')
    )
    const blocks = rawNodes.filter((el) => {
      if (el.tagName.toLowerCase() !== 'a') return true
      // Keep standalone paper <a> buttons only if not already enclosed in a captured block tag
      const href = el.getAttribute('href') ?? ''
      if (!extractArxivIdFromHref(href)) return false
      let parent = el.parentElement
      while (parent && parent !== root) {
        if (/^(?:h[1-4]|p|li|blockquote)$/i.test(parent.tagName)) return false
        parent = parent.parentElement
      }
      return true
    })

    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i]
      const isSelfAnchor = block.tagName.toLowerCase() === 'a'
      const anchors = isSelfAnchor
        ? [block]
        : Array.from(block.querySelectorAll('a[href]'))
      if (anchors.length === 0) continue

      const blockArxivIds = new Set<string>()
      for (const a of anchors) {
        const href = a.getAttribute('href') ?? ''
        const id = extractArxivIdFromHref(href)
        if (id) blockArxivIds.add(id)
      }
      if (blockArxivIds.size === 0) continue

      // Gather contextual paragraphs in the same paper section (bounded by headings or previous paper link blocks)
      const contextParts: string[] = []
      const selfText = (block.textContent ?? '').trim()
      const isPureLinkFooter =
        isSelfAnchor ||
        (selfText.length < 65 &&
          /^(?:paper|read full paper|read the paper|arxiv|pdf|link|source|tweet|code|\||[\s•·→-])+$/i.test(
            selfText
          ))

      if (isPureLinkFooter || selfText.length < 90) {
        // Walk backwards up to 6 blocks until a heading or another paper link footer
        const backward: string[] = []
        for (let j = i - 1; j >= Math.max(0, i - 6); j -= 1) {
          const prev = blocks[j]
          const tag = prev.tagName.toLowerCase()
          const prevAnchors =
            tag === 'a' ? [prev] : Array.from(prev.querySelectorAll('a[href]'))
          const prevHasOtherPaper = prevAnchors.some((a) => {
            const pid = extractArxivIdFromHref(a.getAttribute('href') ?? '')
            return pid !== null && !blockArxivIds.has(pid)
          })
          if (prevHasOtherPaper) break

          const txt = (prev.textContent ?? '').trim()
          if (!txt) continue
          if (BOILERPLATE_BLOCK_RE.test(txt)) break

          if (/^h[1-4]$/.test(tag)) {
            if (txt.length >= 24 && txt.length <= 160) {
              backward.unshift(txt)
            }
            break
          }
          backward.unshift(txt)
          if (backward.join(' ').length >= 650) break
        }
        contextParts.push(...backward)
      } else {
        contextParts.push(selfText)
        // Also look ahead 1-2 sibling paragraphs if they elaborate on this paper without introducing a new paper
        for (let j = i + 1; j <= Math.min(blocks.length - 1, i + 2); j += 1) {
          const next = blocks[j]
          const tag = next.tagName.toLowerCase()
          if (/^h[1-4]$/.test(tag)) break
          const nextAnchors = Array.from(next.querySelectorAll('a[href]'))
          const nextHasOtherPaper = nextAnchors.some((a) => {
            const pid = extractArxivIdFromHref(a.getAttribute('href') ?? '')
            return pid !== null && !blockArxivIds.has(pid)
          })
          if (nextHasOtherPaper) break
          const txt = (next.textContent ?? '').trim()
          if (txt.length >= 35 && !BOILERPLATE_BLOCK_RE.test(txt)) {
            contextParts.push(txt)
          }
        }
      }

      const excerpt = cleanBreakdownText(contextParts)
      for (const arxivId of blockArxivIds) {
        const existing = results.get(arxivId)
        if (!existing || excerpt.length > existing.curatorExcerpt.length) {
          results.set(arxivId, {
            arxivId,
            curatorName,
            curatorIssueTitle: issueTitle,
            curatorIssueUrl: issueUrl,
            curatorIssuePublishedAt: issuePublishedAt,
            curatorExcerpt: excerpt,
          })
        }
      }
    }
  } catch {
    // Fallback regex sweep if HTML is malformed
    const hrefRe = /href=["']([^"']+)["']/gi
    let match: RegExpExecArray | null
    while ((match = hrefRe.exec(html)) !== null) {
      const arxivId = extractArxivIdFromHref(match[1])
      if (arxivId && !results.has(arxivId)) {
        results.set(arxivId, {
          arxivId,
          curatorName,
          curatorIssueTitle: issueTitle,
          curatorIssueUrl: issueUrl,
          curatorIssuePublishedAt: issuePublishedAt,
          curatorExcerpt: '',
        })
      }
    }
  }

  return Array.from(results.values())
}

const arxivBatchXml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  trimValues: true,
})

function readXmlText(val: unknown): string {
  if (val === null || val === undefined) return ''
  if (typeof val === 'string' || typeof val === 'number') return String(val)
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>
    if ('#text' in obj) return String(obj['#text'] ?? '')
  }
  return ''
}

export interface ResolvedArxivMetadata {
  arxivId: string
  title: string
  authors: string | null
  abstract: string
  publishedAt: string
  venue: string | null
  peerReviewTier: string | null
}

/**
 * Batch-resolves canonical ArXiv paper metadata in a single fast API call.
 */
export async function fetchArxivMetadataBatch(
  arxivIds: string[]
): Promise<Map<string, ResolvedArxivMetadata>> {
  const uniqueIds = Array.from(
    new Set(arxivIds.map((id) => id.trim()).filter((id) => /^\d{4}\.\d{4,5}$/.test(id)))
  ).slice(0, 28)
  const out = new Map<string, ResolvedArxivMetadata>()
  if (uniqueIds.length === 0) return out

  try {
    const endpoint = `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(
      uniqueIds.join(',')
    )}&max_results=${uniqueIds.length}`
    const res = await cleanHttpFetch(endpoint, {
      accept: 'application/atom+xml, application/xml, text/xml',
      timeoutMs: 12000,
    })
    if (!res.ok) return out

    const xml = await res.text()
    const parsed = arxivBatchXml.parse(xml) as {
      feed?: { entry?: Record<string, unknown> | Array<Record<string, unknown>> }
    }
    const rawEntries = parsed.feed?.entry
    const entries = Array.isArray(rawEntries)
      ? rawEntries
      : rawEntries
      ? [rawEntries]
      : []

    for (const entry of entries) {
      const idUrl = readXmlText(entry.id)
      const idMatch = idUrl.match(/(\d{4}\.\d{4,5})(?:v\d+)?$/)
      const arxivId = idMatch?.[1] ?? ''
      const title = stripHtmlToSnippet(readXmlText(entry.title), 240)
      const abstract = stripHtmlToSnippet(readXmlText(entry.summary), 1400)
      if (!arxivId || !title || abstract.length < 80) continue

      const rawAuthors = entry.author
      const authorArr = Array.isArray(rawAuthors)
        ? rawAuthors
        : rawAuthors
        ? [rawAuthors]
        : []
      const authors =
        authorArr
          .slice(0, 4)
          .map((a) =>
            readXmlText((a as Record<string, unknown>).name).trim()
          )
          .filter(Boolean)
          .join(', ') || null

      const commentText = readXmlText(entry['arxiv:comment'])
      const journalRef = readXmlText(entry['arxiv:journal_ref'])
      const venueInfo = extractVenueFromText(commentText, journalRef)

      out.set(arxivId, {
        arxivId,
        title,
        authors,
        abstract,
        publishedAt: safeIsoDate(readXmlText(entry.published) || readXmlText(entry.updated)),
        venue: venueInfo?.venue ?? null,
        peerReviewTier: venueInfo?.tier ?? null,
      })
    }
  } catch {
    // Graceful fallback: return whatever succeeded
  }

  return out
}

const MAX_CURATED_PAPER_AGE_DAYS = 180

/**
 * Resolves curated paper candidates into first-class Wirecut paper items,
 * preserving transparent curator provenance and editorial breakdown prose.
 */
export async function resolveCuratedPaperItems(
  candidates: CitedPaperCandidate[]
): Promise<RawFetchedItem[]> {
  if (candidates.length === 0) return []

  // Deduplicate by ArXiv ID keeping the richest breakdown excerpt
  const byId = new Map<string, CitedPaperCandidate>()
  for (const c of candidates) {
    const prev = byId.get(c.arxivId)
    if (!prev || c.curatorExcerpt.length > prev.curatorExcerpt.length) {
      byId.set(c.arxivId, c)
    }
  }

  // Prefer newer ArXiv YYMM prefixes first so historical references (e.g. 1706.03762)
  // don't consume our batch resolution slots
  const now = new Date()
  const cutoffMs = now.getTime() - MAX_CURATED_PAPER_AGE_DAYS * 24 * 3600 * 1000
  const recentCandidates = Array.from(byId.values())
    .filter((c) => {
      const yy = Number(c.arxivId.slice(0, 2))
      const mm = Number(c.arxivId.slice(2, 4))
      if (!Number.isFinite(yy) || !Number.isFinite(mm) || mm < 1 || mm > 12) {
        return true
      }
      const approxMs = Date.UTC(2000 + yy, mm - 1, 15)
      // Allow ~45d buffer around YYMM approximation before checking exact ArXiv date
      return approxMs >= cutoffMs - 45 * 24 * 3600 * 1000
    })
    .sort((a, b) => b.arxivId.localeCompare(a.arxivId))
    .slice(0, 24)

  if (recentCandidates.length === 0) return []

  const metaMap = await fetchArxivMetadataBatch(
    recentCandidates.map((c) => c.arxivId)
  )

  const items: RawFetchedItem[] = []
  for (const cand of recentCandidates) {
    const meta = metaMap.get(cand.arxivId)
    if (!meta) continue

    const pubMs = new Date(meta.publishedAt).getTime()
    if (!Number.isNaN(pubMs) && pubMs < cutoffMs) continue

    const hasBreakdown = cand.curatorExcerpt.length >= 85
    const cardSnippet = hasBreakdown
      ? cand.curatorExcerpt.slice(0, 420)
      : meta.abstract.slice(0, 420)

    items.push({
      externalId: `curated-paper-${cand.curatorName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')}-${cand.arxivId}`,
      url: `https://arxiv.org/abs/${cand.arxivId}`,
      title: meta.title.startsWith('[Paper]')
        ? meta.title
        : `[Paper] ${meta.title}`,
      author: meta.authors,
      snippet: cardSnippet,
      publishedAt: meta.publishedAt,
      commentsUrl: cand.curatorIssueUrl,
      scorePoints: 0,
      commentCount: 0,
      rawMeta: {
        signalKind: 'specialist_endorsement',
        contentKind: 'paper',
        editorialSource: cand.curatorName,
        curatorCited: true,
        curatorName: cand.curatorName,
        curatorIssueTitle: cand.curatorIssueTitle,
        curatorIssueUrl: cand.curatorIssueUrl,
        curatorExcerpt: hasBreakdown ? cand.curatorExcerpt : null,
        arxivId: cand.arxivId,
        arxivAbstract: meta.abstract,
        ...(meta.venue && meta.peerReviewTier
          ? { venue: meta.venue, peerReviewTier: meta.peerReviewTier }
          : {}),
      },
    })
  }

  return items
}

/**
 * Extracts a substantive lead excerpt from full newsletter HTML when the RSS
 * <description> field is missing, terse, or clickbait-teaser-only.
 */
export function extractRichLeadFromHtml(
  html: string,
  title: string,
  maxLen = 360
): string {
  if (!html || html.length < 80) return ''
  try {
    const { document } = parseHTML(`<div>${html}</div>`)
    const paragraphs = Array.from(document.querySelectorAll('p, li'))
      .map((el) => stripHtmlToSnippet(el.textContent ?? '', 340))
      .filter((t) => {
        if (t.length < 48) return false
        if (BOILERPLATE_BLOCK_RE.test(t)) return false
        if (t.toLowerCase() === title.toLowerCase()) return false
        if (/^(?:read in browser|view online|forward to a friend|estimated reading time)/i.test(t)) {
          return false
        }
        return true
      })

    if (paragraphs.length === 0) return ''
    const lead = paragraphs.slice(0, 2).join(' ')
    return lead.length <= maxLen
      ? lead
      : `${lead.slice(0, maxLen - 1).trimEnd()}…`
  } catch {
    return ''
  }
}
