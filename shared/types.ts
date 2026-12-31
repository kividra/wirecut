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
  | 'openrouter'
  | 'perplexity'
  | 'gemini'
  | 'openai'
  | 'anthropic'
  | 'cheaperinference'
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
  webSearchEnabled?: boolean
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

export type SourceEpistemicRole =
  | 'primary_practitioner'
  | 'research_frontier'
  | 'skeptic_contrarian'
  | 'artifact_stream'

export interface SourceScoutMeta {
  epistemicRole: SourceEpistemicRole
  rationale: string
  blindspotCovered: string
  knownBias: string
  verifiedPostsPerMonth?: number | null
  verifiedAvgWords?: number | null
  scoutedForTopics?: string[]
  scoutedAt: string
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
  scoutMeta?: SourceScoutMeta | null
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

export interface LlmModelOption {
  id: string
  label: string
  description?: string
  supportsWebSearch?: boolean
}

export interface LlmModelListResponse {
  provider: LlmProviderType
  models: LlmModelOption[]
  source: 'live' | 'preset'
  warning?: string | null
}

export type ScoutDepth = 'fast' | 'deep'

export interface ScoutRequest {
  /** Target a specific topic ID, or omit/null to scout across all enabled topics */
  topicId?: string | null
  depth?: ScoutDepth
  includeTasteHistory?: boolean
  steeringNote?: string
  /** Optional per-run model ID override (uses profile.llmConfig.model when omitted) */
  model?: string
}

export type ScoutCandidateStatus =
  | 'verified'
  | 'unreachable'
  | 'duplicate'
  | 'rejected_low_quality'

export interface ScoutCandidateResult {
  id: string
  name: string
  authorOrOrg: string
  connectorType: ConnectorType
  urlOrQuery: string
  siteUrl: string
  epistemicRole: SourceEpistemicRole
  rationale: string
  blindspotCovered: string
  knownBias: string
  recommendedScope: 'topic' | 'global'
  recommendedTopicId: string | null
  recommendedTopicName: string | null
  status: ScoutCandidateStatus
  rejectionReason?: string | null
  verifiedPostsPerMonth?: number | null
  daysSinceLatestPost?: number | null
  verifiedAvgWords?: number | null
  sampleTitles: string[]
  semanticAlignment?: number | null
  antiInterestWarning?: string | null
}

export interface ScoutBroadFirehoseHint {
  sourceId: string
  name: string
  connectorType: ConnectorType
  urlOrQuery: string
}

export interface ScoutRunResponse {
  provider: LlmProviderType
  model: string
  usedWebSearch: boolean
  depth: ScoutDepth
  contextSummary: {
    topicNames: string[]
    existingSourceCount: number
    mutedSourceCount: number
    positiveSampleCount: number
    negativeSampleCount: number
    usedTasteHistory: boolean
  }
  blindspotSummary: string
  verified: ScoutCandidateResult[]
  discarded: ScoutCandidateResult[]
  broadFirehoses: ScoutBroadFirehoseHint[]
  durationMs: number
}

export interface ScoutApplyItem {
  connectorType: ConnectorType
  name: string
  urlOrQuery: string
  siteUrl: string
  topicId: string | null
  status: 'active' | 'trial' | 'pinned'
  scoutMeta: SourceScoutMeta
}

export interface ScoutApplyRequest {
  sources: ScoutApplyItem[]
  muteSourceIds?: string[]
}

export interface TopicCoachMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface TopicCoachDraftTopic {
  name: string
  description: string
  keywords: string[]
  lens: ReaderLens
  weight: number
  rationale?: string
}

export interface TopicCoachDraft {
  topics: TopicCoachDraftTopic[]
  suggestedAntiInterests: string[]
  scoutSteeringHint?: string
}

export interface TopicCoachRequest {
  messages: TopicCoachMessage[]
  /** Optional per-request model ID override (uses profile.llmConfig.model when omitted) */
  model?: string
}

export interface TopicCoachResponse {
  reply: string
  questions: string[]
  draft: TopicCoachDraft | null
  readyToSave: boolean
  provider: LlmProviderType
  model: string
}
