import type {
  BriefingEdition,
  CleanArticleResponse,
  ConnectorType,
  ContentKind,
  DiscoveredFeedCandidate,
  FeedbackValue,
  LlmModelListResponse,
  LlmProviderType,
  RankingModelState,
  ReaderLens,
  ScoutApplyRequest,
  ScoutRequest,
  ScoutRunResponse,
  Source,
  SourceStatus,
  StagedSummary,
  StoryCluster,
  Topic,
  TopicCoachRequest,
  TopicCoachResponse,
  TopicContentMix,
  UserProfile,
} from '@shared/types.ts'

export interface EmbeddingRuntimeStatus {
  state: 'idle' | 'loading' | 'ready'
  model: string | null
}

export interface BootstrapPayload {
  profile: UserProfile
  topics: Topic[]
  sources: Source[]
  latestBriefing: BriefingEdition | null
  stagedSummary: StagedSummary
  catalogCount: number
  embeddingStatus?: EmbeddingRuntimeStatus
}

export class ApiError extends Error {
  status: number
  authRequired: boolean

  constructor(message: string, status: number, authRequired = false) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.authRequired = authRequired
  }
}

async function jsonRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  })
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}))
    throw new ApiError(
      errBody.error || `Request failed (${res.status})`,
      res.status,
      Boolean(errBody.authRequired || res.status === 401)
    )
  }
  return res.json() as Promise<T>
}

export const api = {
  authStatus: () =>
    jsonRequest<{
      authEnabled: boolean
      authenticated: boolean
      feedToken: string | null
    }>('/api/auth/status'),

  login: (password: string) =>
    jsonRequest<{
      authenticated: boolean
      authEnabled: boolean
      feedToken?: string | null
    }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ password }),
    }),

  logout: () =>
    jsonRequest<{ authenticated: boolean }>('/api/auth/logout', {
      method: 'POST',
    }),

  importOpml: (opmlXml: string) =>
    jsonRequest<{
      imported: number
      skipped: number
      invalid: number
      syncing?: boolean
      totalParsed: number
      sources: Source[]
    }>('/api/sources/opml', {
      method: 'POST',
      body: JSON.stringify({ opmlXml }),
    }),

  bootstrap: () => jsonRequest<BootstrapPayload>('/api/bootstrap'),

  heartbeat: () =>
    jsonRequest<{
      stagedSummary: StagedSummary
      syncInProgress: boolean
      embeddingStatus?: EmbeddingRuntimeStatus
    }>('/api/heartbeat', { method: 'POST' }),

  flushStagedFeed: () =>
    jsonRequest<{
      flushed: StagedSummary
      stagedSummary: StagedSummary
      sources: Source[]
      latestBriefing: BriefingEdition
    }>('/api/feed/flush', { method: 'POST' }),

  runAutoDiscovery: () =>
    jsonRequest<{
      addedCount: number
      addedSources: Source[]
      probedDomains: number
      sources: Source[]
      stagedSummary: StagedSummary
    }>('/api/sources/discover-auto', { method: 'POST' }),

  scoutSources: (req: ScoutRequest) =>
    jsonRequest<ScoutRunResponse>('/api/sources/scout', {
      method: 'POST',
      body: JSON.stringify(req),
    }),

  applyScoutedSources: (req: ScoutApplyRequest) =>
    jsonRequest<{
      addedCount: number
      mutedCount: number
      syncing: boolean
      sources: Source[]
    }>('/api/sources/scout/apply', {
      method: 'POST',
      body: JSON.stringify(req),
    }),

  listLlmModels: (payload?: {
    provider?: LlmProviderType
    apiKey?: string
    baseUrl?: string
  }) =>
    jsonRequest<LlmModelListResponse>('/api/llm/models', {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    }),

  fetchStream: (params: {
    topicId?: string
    connectorType?: ConnectorType
    contentKind?: ContentKind
    sourceId?: string
    savedOnly?: boolean
    unreadOnly?: boolean
    showGated?: boolean
    q?: string
    limit?: number
  }) => {
    const sp = new URLSearchParams()
    if (params.topicId) sp.set('topicId', params.topicId)
    if (params.connectorType) sp.set('connectorType', params.connectorType)
    if (params.contentKind) sp.set('contentKind', params.contentKind)
    if (params.sourceId) sp.set('sourceId', params.sourceId)
    if (params.savedOnly) sp.set('savedOnly', 'true')
    if (params.unreadOnly) sp.set('unreadOnly', 'true')
    if (params.showGated) sp.set('showGated', 'true')
    if (params.q) sp.set('q', params.q)
    if (params.limit) sp.set('limit', String(params.limit))
    return jsonRequest<{
      clusters: StoryCluster[]
      stagedSummary: StagedSummary
    }>(`/api/stream?${sp.toString()}`)
  },

  loadMoreStream: (payload: {
    topicId?: string
    connectorType?: ConnectorType
    contentKind?: ContentKind
    sourceId?: string
    unreadOnly?: boolean
    showGated?: boolean
    q?: string
    excludeIds: string[]
  }) =>
    jsonRequest<{
      clusters: StoryCluster[]
      deepFetched: number
      stagedSummary: StagedSummary
    }>('/api/stream/load-more', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  recordImpressions: (clusterIds: string[]) =>
    jsonRequest<{ incremented: number; fatigued: number }>(
      '/api/stream/impressions',
      {
        method: 'POST',
        body: JSON.stringify({ clusterIds }),
      }
    ),

  triggerSync: (forceBriefing = true) =>
    jsonRequest<{
      summary: {
        sourcesChecked: number
        sourcesSucceeded: number
        newItems: number
        clustersRanked: number
        discoveredSources: number
      }
      profile: UserProfile
      sources: Source[]
      latestBriefing: BriefingEdition | null
      stagedSummary: StagedSummary
    }>('/api/sync', {
      method: 'POST',
      body: JSON.stringify({ forceBriefing }),
    }),

  generateBriefing: () =>
    jsonRequest<{ briefing: BriefingEdition; stagedSummary: StagedSummary }>(
      '/api/briefing/generate',
      {
        method: 'POST',
      }
    ),

  interactCluster: (
    clusterId: string,
    action: {
      markRead?: boolean
      toggleSaved?: boolean
      feedback?: FeedbackValue
    }
  ) =>
    jsonRequest<{ cluster: StoryCluster; sources: Source[]; topics?: Topic[] }>(
      `/api/clusters/${clusterId}/interact`,
      {
        method: 'POST',
        body: JSON.stringify(action),
      }
    ),

  openReader: (clusterId: string, refresh = false) =>
    jsonRequest<{ article: CleanArticleResponse; cluster: StoryCluster }>(
      `/api/clusters/${clusterId}/reader${refresh ? '?refresh=true' : ''}`
    ),

  completeOnboarding: (payload: {
    antiInterestsText: string
    topics: Array<{
      id?: string
      name: string
      description: string
      enabled: boolean
      weight?: number
      lens?: ReaderLens
      contentMix?: TopicContentMix
    }>
  }) =>
    jsonRequest<{
      profile: UserProfile
      topics: Topic[]
      sources: Source[]
      latestBriefing: BriefingEdition | null
      stagedSummary?: StagedSummary
    }>('/api/onboarding/complete', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateProfile: (patch: Partial<UserProfile>) =>
    jsonRequest<{ profile: UserProfile }>('/api/profile', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  saveTopic: (topic: {
    id?: string
    name: string
    description: string
    keywords?: string[]
    weight?: number
    color?: string | null
    lens?: ReaderLens
    contentMix?: TopicContentMix | null
    enabled?: boolean
  }) =>
    jsonRequest<{
      topic: Topic
      topics: Topic[]
      sources: Source[]
      stagedSummary?: StagedSummary
    }>('/api/topics', {
      method: 'POST',
      body: JSON.stringify(topic),
    }),

  coachTopics: (req: TopicCoachRequest) =>
    jsonRequest<TopicCoachResponse>('/api/topics/coach', {
      method: 'POST',
      body: JSON.stringify(req),
    }),

  updateTopicColor: (id: string, color: string | null) =>
    jsonRequest<{ topic: Topic; topics: Topic[] }>(`/api/topics/${id}/color`, {
      method: 'PATCH',
      body: JSON.stringify({ color }),
    }),

  deleteTopic: (id: string) =>
    jsonRequest<{ topics: Topic[]; sources?: Source[] }>(`/api/topics/${id}`, {
      method: 'DELETE',
    }),

  discoverSource: (url: string) =>
    jsonRequest<{ candidates: DiscoveredFeedCandidate[] }>(
      '/api/sources/discover',
      {
        method: 'POST',
        body: JSON.stringify({ url }),
      }
    ),

  addSource: (input: {
    connectorType: ConnectorType
    name: string
    urlOrQuery: string
    siteUrl?: string
    topicId?: string | null
    status?: SourceStatus
  }) =>
    jsonRequest<{ source: Source; sources: Source[] }>('/api/sources', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  setSourceStatus: (id: string, status: SourceStatus) =>
    jsonRequest<{ source: Source; sources: Source[] }>(`/api/sources/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),

  deleteSource: (id: string) =>
    jsonRequest<{ sources: Source[] }>(`/api/sources/${id}`, {
      method: 'DELETE',
    }),

  fetchRankingModel: () =>
    jsonRequest<{ rankingModel: RankingModelState }>('/api/ranking-model'),

  resetRankingModel: () =>
    jsonRequest<{ rankingModel: RankingModelState }>(
      '/api/ranking-model/reset',
      { method: 'POST' }
    ),

  verifyEmbeddingModel: (
    model: string,
    kind: 'bi_encoder' | 'cross_encoder' = 'bi_encoder'
  ) =>
    jsonRequest<{
      verified: boolean
      kind: 'bi_encoder' | 'cross_encoder'
      model: string
      dims: number
      dtype: string
      profile: UserProfile
    }>('/api/embeddings/verify', {
      method: 'POST',
      body: JSON.stringify({ model, kind }),
    }),
}
