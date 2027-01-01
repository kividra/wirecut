import type { StoryCluster } from '../../shared/types.ts'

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

function escapeXml(str: string): string {
  return stripIllegalXmlChars(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function buildCuratedRssXml(
  clusters: StoryCluster[],
  siteBaseUrl: string
): string {
  const nowRfc = new Date().toUTCString()

  const itemsXml = clusters
    .map((c) => {
      const pubDate = new Date(c.publishedAt).toUTCString()
      const sourcesLine = c.sources
        .map(
          (s) =>
            `${s.sourceName}${s.scorePoints > 0 ? ` (${s.scorePoints} pts)` : ''}`
        )
        .join(' · ')
      const desc = [
        c.summaryTakeaway || c.snippet,
        c.whyItMatters ? `Why it matters: ${c.whyItMatters}` : '',
        sourcesLine ? `Sources: ${sourcesLine}` : '',
      ]
        .filter(Boolean)
        .join('\n\n')

      return `    <item>
      <title>${escapeXml(c.representativeTitle)}</title>
      <link>${escapeXml(c.canonicalUrl)}</link>
      <guid isPermaLink="false">wirecut-cluster-${escapeXml(c.id)}</guid>
      <pubDate>${escapeXml(pubDate)}</pubDate>
      ${c.primaryTopicName ? `<category>${escapeXml(c.primaryTopicName)}</category>` : ''}
      <description>${escapeXml(desc)}</description>
    </item>`
    })
    .join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Wirecut — Curated Personal Stream</title>
    <link>${escapeXml(siteBaseUrl)}</link>
    <description>Personal high-signal feed ranked by topics, source trust, and mute rules.</description>
    <lastBuildDate>${escapeXml(nowRfc)}</lastBuildDate>
${itemsXml}
  </channel>
</rss>`
}
