/**
 * Single-source policy & operational constants shared across server, shared, electron, and web.
 * Every cross-layer limit, bound, and default is defined once here and referenced everywhere.
 */

export const TOPIC_WEIGHT = {
  min: 0.5,
  max: 2.0,
  default: 1.0,
  step: 0.1,
} as const

export const TOPIC_NAME_MIN_LENGTH = 2

export const SOURCE_TRUST = {
  pinned: 0.9,
  active: 0.7,
  trial: 0.5,
  muted: 0.1,
  decayCutoff: 0.25,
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

export const CONTENT_MIX_PRIMARY_SHARE = {
  min: 0.3,
  max: 0.9,
  default: 0.5,
  stepPercent: 5,
} as const

export const BRIEFING_ITEMS = {
  min: 5,
  max: 20,
  default: 12,
} as const

export const BRIEFING_SCORE_BOOST_MAX = 20
export const TOPIC_COACH_MAX_TOPICS = 5

export const API_KEY_MIN_LENGTH = 6
export const API_CREDENTIAL_MAX_LENGTH = 512
export const OLLAMA_DEFAULT_BASE_URL = 'http://127.0.0.1:11434'
export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'
export const PERPLEXITY_BASE_URL = 'https://api.perplexity.ai'
export const CHEAPER_INFERENCE_BASE_URL = 'https://api.cheaperinference.com/v1'
export const DEFAULT_LOCAL_EMBEDDING_MODEL =
  'onnx-community/embeddinggemma-2-ONNX'
export const DEFAULT_CROSS_ENCODER_MODEL = 'Xenova/ms-marco-MiniLM-L-6-v2'
export const DEFAULT_LLM_MODELS = {
  none: '',
  openrouter: 'google/gemini-2.5-flash:online',
  perplexity: 'sonar-pro',
  gemini: 'gemini-flash-latest',
  openai: 'gpt-4o-mini',
  anthropic: 'claude-3-5-haiku-latest',
  cheaperinference: 'gemini-flash-latest',
  ollama: 'llama3.2',
} as const
export const DEFAULT_EMBEDDING_MODELS = {
  local: DEFAULT_LOCAL_EMBEDDING_MODEL,
  openrouter: 'openai/text-embedding-3-small',
  ollama: 'nomic-embed-text',
} as const
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30

export const MAX_FEED_AGE_DAYS = 60
export const MAX_RESEARCH_AGE_DAYS = 150
export const MAX_CURATED_AGE_DAYS = 240

export const SNIPPET_MIN_CHARS = 30
export const SNIPPET_MAX_CHARS = 320
export const TITLE_MAX_CHARS = 220
export const READING_WPM = 220
export const MUTED_TERM_MIN_CHARS = 3
export const MIN_LEXICAL_TERM_CHARS = 2

export const IMPRESSION_BATCH_MAX = 40
export const IMPRESSION_FATIGUE_MIN_VIEWS = 2
export const STREAM_LOAD_MORE_MIN_THRESHOLD = 10
export const CROSS_ENCODER_BG_MAX_PAIRS = 40
export const POSITIVE_TASTE_HISTORY_LIMIT = 120

export const HN_TOPIC_MIN_POINTS = 25
export const HN_SEARCH_MIN_POINTS = 5
export const MAX_ARXIV_CATEGORIES = 3

export const MS_PER_DAY = 24 * 3600 * 1000
export const ISO_DATE_LENGTH = 10

export const TOAST_DURATION_MS = 3800
export const DEFAULT_PORT = 3456
