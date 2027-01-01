import { XMLParser } from 'fast-xml-parser'
import type { Source, Topic } from '../../shared/types.ts'

export interface ParsedOpmlFeed {
  xmlUrl: string
  htmlUrl: string
  title: string
  folder: string | null
}

const opmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  allowBooleanAttributes: true,
  trimValues: true,
})

function stripIllegalXmlChars(str: string): string {
  let out = ''
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i)
    if (
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      (code >= 0x20 && code !== 0x7f)
    ) {
      out += str[i]
    }
  }
  return out
}

function escapeXmlAttr(value: string): string {
  return stripIllegalXmlChars(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function getAttr(node: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const val = node[`@_${key}`]
    if (typeof val === 'string' && val.trim()) {
      return val.trim()
    }
  }
  return ''
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (!value) return []
  return Array.isArray(value) ? value : [value]
}

export function parseOpmlFeeds(xml: string): ParsedOpmlFeed[] {
  const parsed = opmlParser.parse(xml) as {
    opml?: { body?: { outline?: unknown } }
  }
  const rootOutlines = asArray(parsed?.opml?.body?.outline)
  const results: ParsedOpmlFeed[] = []
  const seen = new Set<string>()

  const walk = (nodes: unknown[], currentFolder: string | null) => {
    for (const raw of nodes) {
      if (!raw || typeof raw !== 'object') continue
      const node = raw as Record<string, unknown>
      const xmlUrl = getAttr(node, 'xmlUrl', 'xmlurl', 'url')
      const htmlUrl = getAttr(node, 'htmlUrl', 'htmlurl')
      const label = getAttr(node, 'title', 'text')
      const children = asArray(node.outline)

      if (xmlUrl) {
        const key = xmlUrl.trim().toLowerCase()
        if (!seen.has(key)) {
          seen.add(key)
          let fallbackName = xmlUrl
          try {
            fallbackName = new URL(xmlUrl).hostname.replace(/^www\./, '')
          } catch {
            // keep raw string
          }
          results.push({
            xmlUrl,
            htmlUrl: htmlUrl || xmlUrl,
            title: label || fallbackName,
            folder: currentFolder,
          })
        }
      }

      if (children.length > 0) {
        const nextFolder = !xmlUrl && label ? label : currentFolder
        walk(children, nextFolder)
      }
    }
  }

  walk(rootOutlines, null)
  return results
}

export function buildOpmlXml(sources: Source[], topics: Topic[]): string {
  const topicNameById = new Map(topics.map((t) => [t.id, t.name]))
  const rssSources = sources.filter(
    (s) => s.connectorType === 'rss' && s.status !== 'muted'
  )

  const groups = new Map<string, Source[]>()
  for (const source of rssSources) {
    const folder =
      (source.topicId && topicNameById.get(source.topicId)) || 'Wirecut'
    const bucket = groups.get(folder) ?? []
    bucket.push(source)
    groups.set(folder, bucket)
  }

  const nowRfc = new Date().toUTCString()
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<opml version="2.0">',
    '  <head>',
    '    <title>Wirecut Subscriptions</title>',
    `    <dateCreated>${escapeXmlAttr(nowRfc)}</dateCreated>`,
    '  </head>',
    '  <body>',
  ]

  for (const [folder, items] of groups.entries()) {
    lines.push(
      `    <outline text="${escapeXmlAttr(folder)}" title="${escapeXmlAttr(folder)}">`
    )
    for (const s of items) {
      const title = escapeXmlAttr(s.name || s.urlOrQuery)
      const xmlUrl = escapeXmlAttr(s.urlOrQuery)
      const htmlUrl = escapeXmlAttr(s.siteUrl || s.urlOrQuery)
      lines.push(
        `      <outline type="rss" text="${title}" title="${title}" xmlUrl="${xmlUrl}" htmlUrl="${htmlUrl}"/>`
      )
    }
    lines.push('    </outline>')
  }

  lines.push('  </body>')
  lines.push('</opml>')
  return lines.join('\n')
}
