export interface RawFetchedItem {
  externalId: string
  url: string
  title: string
  author?: string | null
  snippet?: string
  publishedAt: string
  commentsUrl?: string | null
  scorePoints?: number
  commentCount?: number
  rawMeta?: Record<string, unknown>
}

export interface FetchSourceResponse {
  notModified?: boolean
  etag?: string | null
  lastModified?: string | null
  items: RawFetchedItem[]
}

import { SNIPPET_MAX_CHARS } from '../../shared/constants.ts'
import { assertSafeOutboundUrl } from '../security.ts'

export const CLEAN_USER_AGENT =
  'Wirecut/1.0 (+https://github.com/kividra/wirecut; Local-First Feed Reader)'

const MAX_REDIRECT_HOPS = 5
const DEFAULT_HTTP_TIMEOUT_MS = 12000
const MAX_UNICODE_CODE_POINT = 0x10ffff
const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000

export async function cleanHttpFetch(
  url: string,
  opts: {
    etag?: string | null
    lastModified?: string | null
    accept?: string
    timeoutMs?: number
  } = {}
): Promise<Response> {
  const headers: Record<string, string> = {
    'User-Agent': CLEAN_USER_AGENT,
    Accept:
      opts.accept ??
      'application/feed+json, application/atom+xml, application/rss+xml, application/xml, text/xml, application/json, text/html;q=0.8, */*;q=0.5',
  }

  if (opts.etag) {
    headers['If-None-Match'] = opts.etag
  }
  if (opts.lastModified) {
    headers['If-Modified-Since'] = opts.lastModified
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS
  let currentUrl = (await assertSafeOutboundUrl(url)).toString()

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const res = await fetch(currentUrl, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })

    if (
      res.status >= 300 &&
      res.status < 400 &&
      res.headers.get('location')
    ) {
      if (hop === MAX_REDIRECT_HOPS) {
        await res.body?.cancel().catch(() => {})
        throw new Error('Too many redirects while fetching outbound URL.')
      }
      const nextRaw = new URL(res.headers.get('location')!, currentUrl).toString()
      currentUrl = (await assertSafeOutboundUrl(nextRaw)).toString()
      // Cancel body stream to avoid leaking sockets on redirect
      await res.body?.cancel().catch(() => {})
      continue
    }

    return res
  }

  throw new Error('Too many redirects while fetching outbound URL.')
}

function safeFromCodePoint(cp: number, fallback: string): string {
  if (!Number.isInteger(cp) || cp < 0 || cp > MAX_UNICODE_CODE_POINT) {
    return fallback
  }
  try {
    return String.fromCodePoint(cp)
  } catch {
    return fallback
  }
}

export function stripHtmlToSnippet(
  htmlOrText: unknown,
  maxLen = SNIPPET_MAX_CHARS
): string {
  if (!htmlOrText) return ''
  const raw = String(htmlOrText)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (match, hex) =>
      safeFromCodePoint(parseInt(hex, 16), match)
    )
    .replace(/&#(\d+);/g, (match, dec) =>
      safeFromCodePoint(parseInt(dec, 10), match)
    )
    .replace(/\s+/g, ' ')
    .trim()

  if (!raw || /^[\s.\-–—•·]+$/.test(raw)) return ''
  if (raw.length <= maxLen) return raw
  return `${raw.slice(0, maxLen - 1).trimEnd()}…`
}

export function safeIsoDate(input: unknown): string {
  if (!input) return new Date().toISOString()
  const parsed = new Date(String(input))
  if (Number.isNaN(parsed.getTime())) return new Date().toISOString()
  // Guard against future timestamps beyond the allowed clock skew
  const maxAllowed = Date.now() + MAX_FUTURE_SKEW_MS
  if (parsed.getTime() > maxAllowed) return new Date().toISOString()
  return parsed.toISOString()
}
