export interface TopicPalette {
  fg: string
  bg: string
  border: string
  dot: string
}

export interface TopicSwatch {
  name: string
  hex: string
}

/**
 * Curated soft pastel swatches shown in the Topic Color Picker so users can
 * pick from the current soft palette in one click or choose any custom color.
 */
export const CURATED_TOPIC_SWATCHES: ReadonlyArray<TopicSwatch> = [
  { name: 'Soft Sky', hex: '#88b4e7' },
  { name: 'Soft Coral', hex: '#e79683' },
  { name: 'Soft Rose', hex: '#e498b4' },
  { name: 'Soft Periwinkle', hex: '#9aaef0' },
  { name: 'Warm Apricot', hex: '#e5b085' },
  { name: 'Soft Lavender', hex: '#b6a0ec' },
  { name: 'Glacier Aqua', hex: '#7ec4d8' },
  { name: 'Soft Blush', hex: '#e38c99' },
  { name: 'Warm Sand', hex: '#dec18c' },
  { name: 'Soft Copper', hex: '#d89b7e' },
  { name: 'Soft Mint', hex: '#82c5a6' },
  { name: 'Soft Sage', hex: '#96c29d' },
]

const TOPIC_PILL_BG_ALPHA = 0.13
const TOPIC_PILL_BORDER_ALPHA = 0.32
const FNV1A_OFFSET_BASIS = 0x811c9dc5
const FNV1A_PRIME = 0x01000193

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '')
  const r = parseInt(clean.slice(0, 2), 16)
  const g = parseInt(clean.slice(2, 4), 16)
  const b = parseInt(clean.slice(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

function buildHexPalette(hex: string): TopicPalette {
  return {
    dot: hex,
    fg: `color-mix(in srgb, ${hex} 88%, #ffffff)`,
    bg: hexToRgba(hex, TOPIC_PILL_BG_ALPHA),
    border: hexToRgba(hex, TOPIC_PILL_BORDER_ALPHA),
  }
}

function fnv1aHash(str: string): number {
  let hash = FNV1A_OFFSET_BASIS
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i)
    hash = Math.imul(hash, FNV1A_PRIME)
  }
  return hash >>> 0
}

export function getTopicHex(
  topicName: string | null | undefined,
  customColor?: string | null
): string {
  if (customColor && /^#[0-9a-fA-F]{6}$/.test(customColor)) {
    return customColor.toLowerCase()
  }
  if (!topicName || !topicName.trim()) return CURATED_TOPIC_SWATCHES[0].hex
  const normalized = topicName.trim().toLowerCase()
  const idx = fnv1aHash(normalized) % CURATED_TOPIC_SWATCHES.length
  return CURATED_TOPIC_SWATCHES[idx].hex
}

export function getTopicPalette(
  topicName: string | null | undefined,
  customColor?: string | null
): TopicPalette {
  const hex = getTopicHex(topicName, customColor)
  return buildHexPalette(hex)
}

const FAVICON_SIZE_PX = 64

export function getFaviconUrl(url: string): string | null {
  try {
    const host = new URL(url).hostname
    if (!host) return null
    return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(
      host
    )}&sz=${FAVICON_SIZE_PX}`
  } catch {
    return null
  }
}
