export type ConnectorType =
  | 'rss'
  | 'hackernews'
  | 'lobsters'
  | 'reddit'
  | 'github'
  | 'bluesky'
  | 'arxiv'

export type SourceStatus = 'pinned' | 'active' | 'trial' | 'decayed' | 'muted'

export type FeedbackValue = -1 | 0 | 1

export type LlmProviderType =
  | 'none'
  | 'cheaperinference'
  | 'gemini'
  | 'openai'
  | 'anthropic'
  | 'openrouter'
  | 'ollama'

export type EmbeddingProviderType =
  | 'local'
  | 'openrouter'
  | 'cheaperinference'
  | 'gemini'
  | 'openai'
  | 'ollama'

export type EmbeddingTextStrategy = 'concise' | 'rich'

export interface LlmConfig {
  provider: LlmProviderType
  apiKey: string
  model: string
  baseUrl?: string
}

export interface EmbeddingConfig {
  provider: EmbeddingProviderType
  model: string
  apiKey?: string
  baseUrl?: string
  textStrategy?: EmbeddingTextStrategy
  savedModels?: string[]
  crossEncoderModel?: string
  savedCrossEncoderModels?: string[]
}

export interface BriefingSchedule {
  syncIntervalMinutes: number
  briefingTimes: string[] // e.g. ["08:00", "18:00"]
  maxBriefingItems: number
}

export type DiversityMode = 'off' | 'balanced' | 'high'

export type ExplorationMode = 'off' | 'low' | 'balanced' | 'high'

export interface UiPrefs {
  density: 'comfortable' | 'compact'
  theme: 'light' | 'dark'
  diversityMode?: DiversityMode
  explorationMode?: ExplorationMode
}

export interface StagedSummary {
  stagedClustersCount: number
  stagedSourcesCount: number
}

export interface UserProfile {
  onboardingCompleted: boolean
  antiInterestsText: string
  mutedTerms: string[]
  briefingSchedule: BriefingSchedule
  llmConfig: LlmConfig
  embeddingConfig: EmbeddingConfig
  uiPrefs: UiPrefs
  lastSyncAt: string | null
  syncInProgress: boolean
}

export type ReaderLens = 'auto' | 'researcher' | 'engineer' | 'balanced'

export type ResolvedReaderLens = 'researcher' | 'engineer' | 'balanced'

export type SignalKind =
  | 'peer_review'
  | 'venue_call'
  | 'specialist_endorsement'
  | 'practitioner_adoption'
  | 'generalist_discussion'
  | 'multi_source'
  | 'unvetted_preprint'

export type ContentKind =
  | 'paper'
  | 'opportunity'
  | 'essay'
  | 'release'
  | 'discussion'
  | 'industry_policy'

export interface TopicContentMix {
  /** Primary content type guaranteed the majority share (null = unconstrained ranking) */
  primaryKind: ContentKind | null
  /** Target share of feed slots reserved for primaryKind (0.3 to 0.9) */
  primaryShare: number
  /** Enabled content types for this topic; unchecked types are strictly filtered out */
  enabledKinds: ContentKind[]
}

export interface SignalBadge {
  kind: SignalKind
  label: string
  meaning: string
  biasWarning: string
}

export interface Topic {
  id: string
  name: string
  description: string
  keywords: string[]
  weight: number
  adaptiveThreshold: number
  color: string | null
  lens: ReaderLens
  contentMix?: TopicContentMix
  enabled: boolean
  createdAt: string
}

export interface SourceStats {
  itemsFetched: number
  upvotes: number
  downvotes: number
  saves: number
  opens: number
  emptySyncs: number
  lastLatencyMs?: number
  lastError?: string
}

export interface Source {
  id: string
  connectorType: ConnectorType
  name: string
  urlOrQuery: string
  siteUrl: string
  topicId: string | null
  status: SourceStatus
  trustScore: number
  discoveryReason: string | null
  staged: boolean
  etag: string | null
  lastModified: string | null
  lastFetchedAt: string | null
  errorStreak: number
  stats: SourceStats
  createdAt: string
}

export interface ClusterSourceBadge {
  itemId: string
  sourceId: string
  sourceName: string
  connectorType: ConnectorType
  sourceStatus: SourceStatus
  url: string
  commentsUrl: string | null
  scorePoints: number
  commentCount: number
}

export interface StoryCluster {
  id: string
  canonicalUrl: string
  representativeTitle: string
  author: string | null
  snippet: string
  summaryTakeaway: string | null
  whyItMatters: string | null
  primaryTopicId: string | null
  primaryTopicName: string | null
  semanticScore: number
  isGated: boolean
  staged: boolean
  tier1Score: number
  finalScore: number
  sourceCount: number
  discussionPoints: number
  commentCount: number
  firstSeenAt: string
  publishedAt: string
  readAt: string | null
  savedAt: string | null
  feedback: FeedbackValue
  sources: ClusterSourceBadge[]
  signalBadges?: SignalBadge[]
  activeLens?: ResolvedReaderLens
  contentKind?: ContentKind
  isExplorationPick?: boolean
}

export interface DiscussionComment {
  id: string
  author: string
  bodyHtml: string
  score?: number
  createdAt?: string
  sourceType: ConnectorType
  sourceLabel: string
  permalink?: string
  replies: DiscussionComment[]
}

export interface CleanArticleResponse {
  clusterId: string
  url: string
  title: string
  byline: string | null
  siteName: string | null
  cleanHtml: string
  excerpt: string | null
  wordCount: number
  readingTimeMinutes: number
  extractedAt: string
  extractionFallback: boolean
  discussions: DiscussionComment[]
}

export interface BriefingEdition {
  id: string
  title: string
  generatedAt: string
  usedLlm: boolean
  overviewMarkdown: string
  clusters: StoryCluster[]
}

export interface DiscoveredFeedCandidate {
  name: string
  connectorType: ConnectorType
  urlOrQuery: string
  siteUrl: string
  description?: string
  sampleCount?: number
}

export type RankingFeatureKey =
  | 'semanticRelevance'
  | 'crossEncoderProb'
  | 'positiveTaste'
  | 'negativeTaste'
  | 'antiInterest'
  | 'sourceTrust'
  | 'freshness'
  | 'corroborationHeat'
  | 'novelty'

export interface RankingModelState {
  weights: Record<RankingFeatureKey, number>
  priors: Record<RankingFeatureKey, number>
  bias: number
  positiveSamples: number
  negativeSamples: number
  crossEncoderCachedCount: number
  crossEncoderModel: string
  interestClusterCount?: number
  updatedAt: string | null
}
