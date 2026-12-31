/**
 * Single-source policy & operational constants shared across server, shared, electron, and web.
 * Keep this flat and minimal — only values that must stay consistent across layers belong here.
 */

export const TOPIC_WEIGHT = {
  min: 0.5,
  max: 2.0,
  default: 1.0,
} as const

export const SOURCE_TRUST = {
  pinned: 0.9,
  active: 0.7,
  trial: 0.5,
  muted: 0.1,
} as const

export const SYNC_INTERVAL_MINUTES = {
  min: 5,
  max: 1440,
  default: 30,
} as const

export const ADAPTIVE_GATE_Z = {
  min: -1.5,
  max: 1.5,
  default: 0,
  step: 0.1,
} as const

export const SNIPPET_MIN_CHARS = 30
export const READING_WPM = 220
export const IMPRESSION_BATCH_MAX = 40
export const DEFAULT_PORT = 3456
export const BRIEFING_SCORE_BOOST_MAX = 20
export const TOPIC_COACH_MAX_TOPICS = 5
