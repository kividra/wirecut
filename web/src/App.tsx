import {
  Bookmark,
  Check,
  ChevronDown,
  Compass,
  Home,
  Keyboard,
  List,
  ListFilter,
  Lock,
  Moon,
  RefreshCw,
  Rows3,
  Rss,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Sun,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  IMPRESSION_BATCH_MAX,
  STREAM_LOAD_MORE_MIN_THRESHOLD,
  TOAST_DURATION_MS,
} from '@shared/constants.ts'
import { ALL_CONTENT_KINDS, CONTENT_KIND_META } from '@shared/metrics.ts'
import type {
  CleanArticleResponse,
  ConnectorType,
  ContentKind,
  FeedbackValue,
  Source,
  StoryCluster,
  Topic,
  UserProfile,
} from '@shared/types.ts'
import { ApiError, api, type EmbeddingRuntimeStatus } from './api.ts'
import {
  OnboardingModal,
  SettingsModal,
} from './components/OnboardingAndSettingsModal.tsx'
import { ReaderDrawer } from './components/ReaderDrawer.tsx'
import { SourceScoutModal } from './components/SourceScoutModal.tsx'
import { SourcesManagerView } from './components/SourcesManagerView.tsx'
import { StoryCard } from './components/StoryCard.tsx'
import {
  KeyboardShortcutsModal,
  ToastBar,
  type ToastItem,
} from './components/ToastAndShortcuts.tsx'
import { TopicCoachModal } from './components/TopicCoachModal.tsx'
import { TopicsAndRulesView } from './components/TopicsAndRulesView.tsx'
import { getTopicPalette } from './topicColors.ts'
import { formatRelativeTime } from './utils.ts'

type ActiveView = 'stream' | 'saved' | 'topics' | 'sources'

const CONNECTOR_CHANNELS: ReadonlyArray<readonly [ConnectorType, string]> = [
  ['rss', 'Blogs'],
  ['hackernews', 'HN'],
  ['lobsters', 'Lobsters'],
  ['github', 'GitHub'],
  ['bluesky', 'Bluesky'],
  ['arxiv', 'ArXiv'],
  ['reddit', 'Reddit'],
]

const MAX_VISIBLE_TOASTS = 3
const SEARCH_DEBOUNCE_MS = 220
const INSTANT_FILTER_CAP = 60
const INITIAL_STREAM_LIMIT = 120
const FILTERED_STREAM_LIMIT = 50
const IMPRESSION_VISIBLE_RATIO = 0.6
const IMPRESSION_DWELL_MS = 1200
const IMPRESSION_FLUSH_MS = 4000
const HEARTBEAT_INTERVAL_MS = 60 * 1000
const SYNC_POLL_INTERVAL_MS = 2500

export default function App() {
  const [loadingInit, setLoadingInit] = useState(true)
  const [initError, setInitError] = useState<string | null>(null)
  const [authLocked, setAuthLocked] = useState(false)
  const [feedToken, setFeedToken] = useState<string | null>(null)
  const [authPassword, setAuthPassword] = useState('')
  const [authError, setAuthError] = useState<string | null>(null)
  const [authSubmitting, setAuthSubmitting] = useState(false)
  const [profile, setProfile] = useState<UserProfile | null>(null)
  const [topics, setTopics] = useState<Topic[]>([])
  const [sources, setSources] = useState<Source[]>([])
  const [streamClusters, setStreamClusters] = useState<StoryCluster[]>([])

  const [activeView, setActiveView] = useState<ActiveView>('stream')
  const [selectedTopicId, setSelectedTopicId] = useState<string>('')
  const [selectedConnector, setSelectedConnector] = useState<
    ConnectorType | ''
  >('')
  const [selectedContentKind, setSelectedContentKind] = useState<
    ContentKind | ''
  >('')
  const [selectedSourceId, setSelectedSourceId] = useState<string>('')
  const [sourceFilterOpen, setSourceFilterOpen] = useState(false)
  const [sourceSearch, setSourceSearch] = useState('')
  const sourcePopoverRef = useRef<HTMLDivElement | null>(null)
  const sourceSearchInputRef = useRef<HTMLInputElement | null>(null)
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [showGated, setShowGated] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [stagedSummary, setStagedSummary] = useState<{
    stagedClustersCount: number
    stagedSourcesCount: number
  }>({ stagedClustersCount: 0, stagedSourcesCount: 0 })
  const [flushingStaged, setFlushingStaged] = useState(false)
  const [loadingMoreStream, setLoadingMoreStream] = useState(false)
  const [exhaustedFilterKey, setExhaustedFilterKey] = useState<string | null>(
    null
  )
  const centerColumnRef = useRef<HTMLElement | null>(null)
  const streamSentinelRef = useRef<HTMLDivElement | null>(null)
  const streamIdsRef = useRef<string[]>([])
  const loadingMoreRef = useRef(false)
  const streamReqSeqRef = useRef(0)
  const streamCacheRef = useRef<Map<string, StoryCluster[]>>(new Map())
  const clusterPoolRef = useRef<Map<string, StoryCluster>>(new Map())

  const [syncing, setSyncing] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [showShortcuts, setShowShortcuts] = useState(false)
  const [showTopicCoach, setShowTopicCoach] = useState(false)
  const [scoutModal, setScoutModal] = useState<{
    open: boolean
    topicId: string | null
    steeringNote?: string
  }>({ open: false, topicId: null })
  const [embeddingStatus, setEmbeddingStatus] =
    useState<EmbeddingRuntimeStatus>({ state: 'idle', model: null })
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const toastSeqRef = useRef(0)

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id))
  }, [])

  const pushToast = useCallback(
    (
      message: string,
      opts?: {
        variant?: 'info' | 'error'
        actionLabel?: string
        onAction?: () => void
        durationMs?: number
      }
    ) => {
      const id = ++toastSeqRef.current
      setToasts((prev) => [
        ...prev.slice(-(MAX_VISIBLE_TOASTS - 1)),
        {
          id,
          message,
          variant: opts?.variant ?? 'info',
          actionLabel: opts?.actionLabel,
          onAction: opts?.onAction,
        },
      ])
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id))
      }, opts?.durationMs ?? TOAST_DURATION_MS)
    },
    []
  )

  // Reader Drawer state
  const [readerCluster, setReaderCluster] = useState<StoryCluster | null>(null)
  const [readerArticle, setReaderArticle] =
    useState<CleanArticleResponse | null>(null)
  const [readerLoading, setReaderLoading] = useState(false)
  const [readerError, setReaderError] = useState<string | null>(null)
  const readerReqSeqRef = useRef(0)
  const colorUpdateSeqRef = useRef<Record<string, number>>({})

  // Keyboard focus index & armed vote highlight (A / D -> Space to confirm)
  const filterKey =
    activeView === 'saved'
      ? 'saved'
      : `${activeView}|${selectedTopicId}|${selectedConnector}|${selectedContentKind}|${selectedSourceId}|${unreadOnly}|${showGated}|${debouncedQuery}`
  const hasMoreStream = exhaustedFilterKey !== filterKey
  const [focusState, setFocusState] = useState<{
    key: string
    idx: number
    armed: 'up' | 'down' | null
  }>({ key: '', idx: 0, armed: null })
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const tabletSearchInputRef = useRef<HTMLInputElement | null>(null)

  const getScrollObserverRoot = useCallback((): HTMLElement | null => {
    const el = centerColumnRef.current
    if (!el) return null
    const overflowY = window.getComputedStyle(el).overflowY
    return overflowY === 'auto' || overflowY === 'scroll' ? el : null
  }, [])

  const scrollStreamToTop = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = centerColumnRef.current
    if (el && getScrollObserverRoot()) {
      el.scrollTo({ top: 0, behavior })
    } else {
      window.scrollTo({ top: 0, behavior })
    }
  }, [getScrollObserverRoot])

  const handleSearchInputChange = useCallback(
    (nextValue: string) => {
      setSearchQuery(nextValue)
      if (nextValue.trim() && activeView !== 'stream') {
        setActiveView('stream')
      }
    },
    [activeView]
  )

  useEffect(() => {
    streamIdsRef.current = streamClusters.map((c) => c.id)
  }, [streamClusters])

  useEffect(() => {
    if (!sourceFilterOpen) return
    const onMouseDown = (e: MouseEvent) => {
      if (
        sourcePopoverRef.current &&
        !sourcePopoverRef.current.contains(e.target as Node)
      ) {
        setSourceFilterOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setSourceFilterOpen(false)
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown, true)
    setTimeout(() => sourceSearchInputRef.current?.focus(), 0)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [sourceFilterOpen])

  useEffect(() => {
    const theme = profile?.uiPrefs?.theme || 'dark'
    const density = profile?.uiPrefs?.density || 'comfortable'
    document.documentElement.dataset.theme = theme
    document.documentElement.dataset.density = density
  }, [profile?.uiPrefs?.theme, profile?.uiPrefs?.density])

  useEffect(() => {
    scrollStreamToTop('auto')
  }, [activeView, scrollStreamToTop])

  useEffect(() => {
    const id = setTimeout(() => {
      setDebouncedQuery(searchQuery.trim())
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(id)
  }, [searchQuery])

  const loadBootstrap = useCallback(async () => {
    try {
      setInitError(null)
      const [data, auth] = await Promise.all([
        api.bootstrap(),
        api.authStatus().catch(() => null),
      ])
      setAuthLocked(false)
      setFeedToken(auth?.feedToken ?? null)
      setProfile(data.profile)
      setTopics(data.topics)
      setSources(data.sources)
      setStagedSummary(data.stagedSummary)
      setSyncing(data.profile.syncInProgress)
      if (data.embeddingStatus) setEmbeddingStatus(data.embeddingStatus)
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setAuthLocked(true)
        return
      }
      setInitError(
        err instanceof Error
          ? err.message
          : 'Could not connect to the Wirecut server.'
      )
    }
  }, [])

  const handleAuthUnlock = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!authPassword.trim() || authSubmitting) return
    setAuthSubmitting(true)
    setAuthError(null)
    try {
      const loginRes = await api.login(authPassword)
      setFeedToken(loginRes.feedToken ?? null)
      setAuthPassword('')
      setAuthLocked(false)
      setLoadingInit(true)
      await loadBootstrap()
    } catch (err) {
      setAuthError(
        err instanceof Error ? err.message : 'Invalid password'
      )
    } finally {
      setAuthSubmitting(false)
      setLoadingInit(false)
    }
  }

  const loadStream = useCallback(async () => {
    const isSavedView = activeView === 'saved'
    const cacheKey = isSavedView
      ? 'saved'
      : `stream|${selectedTopicId}|${selectedConnector}|${selectedContentKind}|${selectedSourceId}|${unreadOnly}|${showGated}|${debouncedQuery}`
    const cached = streamCacheRef.current.get(cacheKey)

    // 1. Instant 0ms render from exact cache OR client-side filtered pool (zero wait for network!)
    if (cached) {
      setStreamClusters(cached)
    } else if ((isSavedView || !debouncedQuery) && clusterPoolRef.current.size > 0) {
      const instant = Array.from(clusterPoolRef.current.values())
        .filter((c) => {
          if (isSavedView) return Boolean(c.savedAt)
          if (c.feedback < 0) return false
          if (!showGated && c.isGated) return false
          if (selectedTopicId && c.primaryTopicId !== selectedTopicId) return false
          if (selectedContentKind && c.contentKind !== selectedContentKind) return false
          if (unreadOnly && c.readAt) return false
          if (
            selectedConnector &&
            !c.sources.some((s) => s.connectorType === selectedConnector)
          ) {
            return false
          }
          if (
            selectedSourceId &&
            !c.sources.some((s) => s.sourceId === selectedSourceId)
          ) {
            return false
          }
          return true
        })
        .sort((a, b) => b.finalScore - a.finalScore)
        .slice(0, INSTANT_FILTER_CAP)
      setStreamClusters(instant)
    }

    // 2. Revalidate silently in the background
    const reqId = ++streamReqSeqRef.current
    const isInitialUnfiltered =
      activeView === 'stream' &&
      !selectedTopicId &&
      !selectedConnector &&
      !selectedContentKind &&
      !selectedSourceId &&
      !unreadOnly &&
      !showGated &&
      !debouncedQuery

    try {
      const res = await api.fetchStream(
        isSavedView
          ? {
              savedOnly: true,
              showGated: true,
              limit: INITIAL_STREAM_LIMIT,
            }
          : {
              topicId: selectedTopicId || undefined,
              connectorType: selectedConnector || undefined,
              contentKind: selectedContentKind || undefined,
              sourceId: selectedSourceId || undefined,
              savedOnly: false,
              unreadOnly,
              showGated,
              q: debouncedQuery || undefined,
              limit: isInitialUnfiltered
                ? INITIAL_STREAM_LIMIT
                : FILTERED_STREAM_LIMIT,
            }
      )

      if (reqId !== streamReqSeqRef.current) return
      for (const item of res.clusters) {
        clusterPoolRef.current.set(item.id, item)
      }
      streamCacheRef.current.set(cacheKey, res.clusters)
      setStreamClusters(res.clusters)
      if (res.stagedSummary) setStagedSummary(res.stagedSummary)
    } catch (err) {
      if (reqId !== streamReqSeqRef.current) return
      if (err instanceof ApiError && err.status === 401) {
        setAuthLocked(true)
        return
      }
      pushToast(
        err instanceof Error ? err.message : 'Could not refresh stream',
        { variant: 'error' }
      )
    }
  }, [
    activeView,
    selectedTopicId,
    selectedConnector,
    selectedContentKind,
    selectedSourceId,
    unreadOnly,
    showGated,
    debouncedQuery,
    pushToast,
  ])

  const handleLoadMoreStream = useCallback(async () => {
    if (activeView !== 'stream' || loadingMoreRef.current || !hasMoreStream)
      return
    loadingMoreRef.current = true
    setLoadingMoreStream(true)
    const reqSnap = streamReqSeqRef.current
    const activeFilterSnap = `${selectedTopicId}|${selectedConnector}|${selectedContentKind}|${selectedSourceId}|${unreadOnly}|${showGated}|${debouncedQuery}`
    try {
      const res = await api.loadMoreStream({
        topicId: selectedTopicId || undefined,
        connectorType: selectedConnector || undefined,
        contentKind: selectedContentKind || undefined,
        sourceId: selectedSourceId || undefined,
        unreadOnly,
        showGated,
        q: debouncedQuery || undefined,
        excludeIds: streamIdsRef.current,
      })
      if (reqSnap !== streamReqSeqRef.current) return
      if (res.stagedSummary) setStagedSummary(res.stagedSummary)
      if (res.clusters.length > 0) {
        for (const item of res.clusters) {
          clusterPoolRef.current.set(item.id, item)
        }
        setStreamClusters((prev) => {
          const seen = new Set(prev.map((c) => c.id))
          const fresh = res.clusters.filter((c) => !seen.has(c.id))
          const merged = fresh.length > 0 ? [...prev, ...fresh] : prev
          streamCacheRef.current.set(`stream|${activeFilterSnap}`, merged)
          return merged
        })
      } else {
        setExhaustedFilterKey(filterKey)
      }
    } catch (err) {
      if (reqSnap === streamReqSeqRef.current) {
        pushToast(
          err instanceof Error ? err.message : 'Could not load more stories',
          { variant: 'error' }
        )
      }
    } finally {
      loadingMoreRef.current = false
      setLoadingMoreStream(false)
    }
  }, [
    activeView,
    filterKey,
    hasMoreStream,
    selectedTopicId,
    selectedConnector,
    selectedContentKind,
    selectedSourceId,
    unreadOnly,
    showGated,
    debouncedQuery,
    pushToast,
  ])

  // Proactive infinite scroll: only trigger when the user has a scrollable list and scrolls near the bottom
  useEffect(() => {
    if (activeView !== 'stream' || !hasMoreStream) return
    if (streamClusters.length < STREAM_LOAD_MORE_MIN_THRESHOLD) return

    const el = streamSentinelRef.current
    if (!el) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          void handleLoadMoreStream()
        }
      },
      { root: getScrollObserverRoot(), rootMargin: '600px 0px' }
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [
    activeView,
    hasMoreStream,
    getScrollObserverRoot,
    handleLoadMoreStream,
    streamClusters.length,
  ])

  // Viewport impression fatigue tracker: records unread/unvoted Stream cards visible >=60% for >=1.2s
  const impressedSessionRef = useRef<Set<string>>(new Set())
  const pendingImpressionsRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    if (activeView !== 'stream' || streamClusters.length === 0) return

    const unreadIds = streamClusters
      .filter((c) => !c.readAt && !c.savedAt && c.feedback === 0)
      .map((c) => c.id)
      .filter((id) => !impressedSessionRef.current.has(id))

    if (unreadIds.length === 0) return

    const timers = new Map<string, number>()

    const flushPending = () => {
      if (pendingImpressionsRef.current.size === 0) return
      const batch = Array.from(pendingImpressionsRef.current).slice(
        0,
        IMPRESSION_BATCH_MAX
      )
      for (const id of batch) pendingImpressionsRef.current.delete(id)
      void api.recordImpressions(batch).catch(() => {
        // non-fatal background telemetry
      })
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const cardId = (entry.target as HTMLElement).id.replace(
            /^story-card-/,
            ''
          )
          if (!cardId || impressedSessionRef.current.has(cardId)) continue

          if (
            entry.isIntersecting &&
            entry.intersectionRatio >= IMPRESSION_VISIBLE_RATIO
          ) {
            if (!timers.has(cardId)) {
              const t = window.setTimeout(() => {
                timers.delete(cardId)
                impressedSessionRef.current.add(cardId)
                pendingImpressionsRef.current.add(cardId)
              }, IMPRESSION_DWELL_MS)
              timers.set(cardId, t)
            }
          } else {
            const existing = timers.get(cardId)
            if (existing !== undefined) {
              window.clearTimeout(existing)
              timers.delete(cardId)
            }
          }
        }
      },
      { root: getScrollObserverRoot(), threshold: [0, IMPRESSION_VISIBLE_RATIO] }
    )

    for (const id of unreadIds) {
      const cardEl = document.getElementById(`story-card-${id}`)
      if (cardEl) observer.observe(cardEl)
    }

    const flushInterval = window.setInterval(flushPending, IMPRESSION_FLUSH_MS)
    const onVisChange = () => {
      if (document.visibilityState === 'hidden') flushPending()
    }
    document.addEventListener('visibilitychange', onVisChange)

    return () => {
      observer.disconnect()
      for (const t of timers.values()) window.clearTimeout(t)
      timers.clear()
      window.clearInterval(flushInterval)
      document.removeEventListener('visibilitychange', onVisChange)
      flushPending()
    }
  }, [activeView, getScrollObserverRoot, streamClusters])

  // Run bootstrap ONCE on initial mount
  useEffect(() => {
    void (async () => {
      try {
        await loadBootstrap()
      } finally {
        setLoadingInit(false)
      }
    })()
  }, [loadBootstrap])

  const hasProfile = Boolean(profile)

  // Reload only the lightweight /api/stream endpoint when filters change
  useEffect(() => {
    if (authLocked || !hasProfile) return
    if (activeView !== 'stream' && activeView !== 'saved') return
    void loadStream()
  }, [activeView, loadStream, authLocked, hasProfile])

  // Active-tab heartbeat every 60s so background discovery runs only while the app is open
  useEffect(() => {
    if (authLocked || !hasProfile) return
    const timer = setInterval(async () => {
      if (document.visibilityState !== 'visible') return
      try {
        const res = await api.heartbeat()
        setStagedSummary(res.stagedSummary)
      } catch {
        // ignore transient glitches
      }
    }, HEARTBEAT_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [authLocked, hasProfile])

  const invalidateStreamCache = useCallback(() => {
    streamCacheRef.current.clear()
    clusterPoolRef.current.clear()
    setExhaustedFilterKey(null)
  }, [])

  useEffect(() => {
    if (!profile?.syncInProgress && !syncing && embeddingStatus.state !== 'loading')
      return
    let cancelled = false
    let pollInFlight = false
    const timer = setInterval(async () => {
      if (pollInFlight || cancelled) return
      pollInFlight = true
      try {
        const hb = await api.heartbeat()
        if (cancelled) return
        setStagedSummary(hb.stagedSummary)
        if (hb.embeddingStatus) setEmbeddingStatus(hb.embeddingStatus)
        if (!hb.syncInProgress && hb.embeddingStatus?.state !== 'loading') {
          const data = await api.bootstrap()
          if (cancelled) return
          setProfile(data.profile)
          setTopics(data.topics)
          setSources(data.sources)
          setStagedSummary(data.stagedSummary)
          if (data.embeddingStatus) setEmbeddingStatus(data.embeddingStatus)
          setSyncing(false)
          invalidateStreamCache()
          await loadStream()
        }
      } catch {
        // ignore transient poll errors
      } finally {
        pollInFlight = false
      }
    }, SYNC_POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [
    profile?.syncInProgress,
    syncing,
    embeddingStatus.state,
    invalidateStreamCache,
    loadStream,
  ])

  const handleSyncNow = useCallback(async () => {
    if (syncing) return
    setSyncing(true)
    try {
      const res = await api.triggerSync(false)
      setProfile(res.profile)
      setSources(res.sources)
      setStagedSummary(res.stagedSummary)
      invalidateStreamCache()
      await loadStream()
      const n = res.summary.newItems
      pushToast(
        n > 0
          ? `Synced ${n} new ${n === 1 ? 'story' : 'stories'}`
          : 'Feed is up to date'
      )
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : 'Sync failed — check network',
        { variant: 'error' }
      )
    } finally {
      setSyncing(false)
    }
  }, [syncing, invalidateStreamCache, loadStream, pushToast])

  const handleFlushStaged = useCallback(async () => {
    if (flushingStaged) return
    setFlushingStaged(true)
    try {
      const res = await api.flushStagedFeed()
      setSources(res.sources)
      setStagedSummary(res.stagedSummary)
      invalidateStreamCache()
      await loadStream()
      scrollStreamToTop('smooth')
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : 'Could not load new stories',
        { variant: 'error' }
      )
    } finally {
      setFlushingStaged(false)
    }
  }, [flushingStaged, invalidateStreamCache, loadStream, pushToast, scrollStreamToTop])

  const patchClusterInState = useCallback((updated: StoryCluster) => {
    const prev = clusterPoolRef.current.get(updated.id)
    const savedChanged = prev ? Boolean(prev.savedAt) !== Boolean(updated.savedAt) : true
    clusterPoolRef.current.set(updated.id, updated)
    if (savedChanged) {
      streamCacheRef.current.delete('saved')
    }
    for (const [key, list] of streamCacheRef.current.entries()) {
      const parts = key.split('|')
      const isUnreadCache = parts[0] === 'stream' && parts[5] === 'true'
      const shouldRemove =
        updated.feedback === -1 || (isUnreadCache && Boolean(updated.readAt))
      const next = shouldRemove
        ? list.filter((c) => c.id !== updated.id)
        : list.map((c) => (c.id === updated.id ? updated : c))
      streamCacheRef.current.set(key, next)
    }
    setStreamClusters((prevList) =>
      updated.feedback === -1
        ? prevList.filter((c) => c.id !== updated.id)
        : prevList.map((c) => (c.id === updated.id ? updated : c))
    )
    setReaderCluster((prevReader) =>
      prevReader && prevReader.id === updated.id ? updated : prevReader
    )
  }, [])

  const interactQueueRef = useRef<Map<string, Promise<void>>>(new Map())

  const enqueueClusterInteract = useCallback(
    (clusterId: string, fn: () => Promise<void>): Promise<void> => {
      const prev = interactQueueRef.current.get(clusterId) ?? Promise.resolve()
      const next = prev.catch(() => undefined).then(fn)
      interactQueueRef.current.set(clusterId, next)
      void next.finally(() => {
        if (interactQueueRef.current.get(clusterId) === next) {
          interactQueueRef.current.delete(clusterId)
        }
      })
      return next
    },
    []
  )

  const handleInteract = useCallback(
    async (
      clusterId: string,
      action: { toggleSaved?: boolean; feedback?: FeedbackValue }
    ) => {
      const prevCluster =
        clusterPoolRef.current.get(clusterId) ??
        streamClusters.find((c) => c.id === clusterId) ??
        null

      // 0ms optimistic update for instant feedback
      if (prevCluster) {
        const optimistic: StoryCluster = {
          ...prevCluster,
          ...(action.toggleSaved
            ? { savedAt: prevCluster.savedAt ? null : new Date().toISOString() }
            : {}),
          ...(action.feedback !== undefined ? { feedback: action.feedback } : {}),
        }
        patchClusterInState(optimistic)
        if (activeView === 'saved' && action.toggleSaved && !optimistic.savedAt) {
          setStreamClusters((prev) => prev.filter((c) => c.id !== clusterId))
        }
      }

      if (action.feedback === -1) {
        const snapshot = prevCluster
          ? { ...prevCluster, feedback: 0 as FeedbackValue }
          : null
        pushToast('Story hidden', {
          actionLabel: 'Undo',
          onAction: () => {
            if (snapshot) {
              clusterPoolRef.current.set(snapshot.id, snapshot)
              setStreamClusters((prev) =>
                prev.some((c) => c.id === snapshot.id)
                  ? prev.map((c) => (c.id === snapshot.id ? snapshot : c))
                  : [snapshot, ...prev]
              )
            }
            void enqueueClusterInteract(clusterId, async () => {
              try {
                const undoRes = await api.interactCluster(clusterId, {
                  feedback: 0,
                })
                invalidateStreamCache()
                setSources(undoRes.sources)
                if (undoRes.topics) setTopics(undoRes.topics)
                await loadStream()
              } catch {
                pushToast('Could not undo', { variant: 'error' })
              }
            })
          },
        })
      }

      await enqueueClusterInteract(clusterId, async () => {
        try {
          const res = await api.interactCluster(clusterId, action)
          patchClusterInState(res.cluster)
          setSources(res.sources)
          if (res.topics) setTopics(res.topics)
          if (activeView === 'saved' && action.toggleSaved && !res.cluster.savedAt) {
            setStreamClusters((prev) => prev.filter((c) => c.id !== clusterId))
          }
        } catch (err) {
          if (prevCluster) {
            clusterPoolRef.current.set(prevCluster.id, prevCluster)
            streamCacheRef.current.clear()
            void loadStream()
          }
          pushToast(
            err instanceof Error ? err.message : 'Action failed',
            { variant: 'error' }
          )
        }
      })
    },
    [
      activeView,
      enqueueClusterInteract,
      patchClusterInState,
      streamClusters,
      pushToast,
      invalidateStreamCache,
      loadStream,
    ]
  )

  const handleCloseReader = useCallback(() => {
    readerReqSeqRef.current += 1
    setReaderCluster(null)
    setReaderError(null)
    setReaderLoading(false)
  }, [])

  const handleOpenReader = useCallback(
    async (cluster: StoryCluster, refresh = false) => {
      const seq = ++readerReqSeqRef.current
      setReaderCluster(cluster)
      setReaderError(null)
      if (!refresh) setReaderArticle(null)
      setReaderLoading(true)
      try {
        const res = await api.openReader(cluster.id, refresh)
        if (seq !== readerReqSeqRef.current) return
        setReaderArticle(res.article)
        patchClusterInState(res.cluster)
      } catch (err) {
        if (seq !== readerReqSeqRef.current) return
        const message =
          err instanceof Error ? err.message : 'Could not extract article'
        setReaderError(message)
        pushToast(message, { variant: 'error' })
      } finally {
        if (seq === readerReqSeqRef.current) {
          setReaderLoading(false)
        }
      }
    },
    [patchClusterInState, pushToast]
  )

  const toggleTheme = async () => {
    if (!profile) return
    const prevTheme = profile.uiPrefs.theme
    const nextTheme = prevTheme === 'dark' ? 'light' : 'dark'
    setProfile((prev) =>
      prev ? { ...prev, uiPrefs: { ...prev.uiPrefs, theme: nextTheme } } : prev
    )
    try {
      const res = await api.updateProfile({
        uiPrefs: { theme: nextTheme } as UserProfile['uiPrefs'],
      })
      setProfile((prev) =>
        prev
          ? {
              ...prev,
              uiPrefs: { ...prev.uiPrefs, theme: res.profile.uiPrefs.theme },
            }
          : res.profile
      )
    } catch {
      setProfile((prev) =>
        prev ? { ...prev, uiPrefs: { ...prev.uiPrefs, theme: prevTheme } } : prev
      )
      pushToast('Could not save theme preference', { variant: 'error' })
    }
  }

  const toggleDensity = async () => {
    if (!profile) return
    const prevDensity = profile.uiPrefs.density
    const nextDensity = prevDensity === 'compact' ? 'comfortable' : 'compact'
    setProfile((prev) =>
      prev
        ? { ...prev, uiPrefs: { ...prev.uiPrefs, density: nextDensity } }
        : prev
    )
    try {
      const res = await api.updateProfile({
        uiPrefs: { density: nextDensity } as UserProfile['uiPrefs'],
      })
      setProfile((prev) =>
        prev
          ? {
              ...prev,
              uiPrefs: { ...prev.uiPrefs, density: res.profile.uiPrefs.density },
            }
          : res.profile
      )
    } catch {
      setProfile((prev) =>
        prev
          ? { ...prev, uiPrefs: { ...prev.uiPrefs, density: prevDensity } }
          : prev
      )
      pushToast('Could not save density preference', { variant: 'error' })
    }
  }

  const activeList = useMemo(() => {
    if (activeView === 'stream' || activeView === 'saved') return streamClusters
    return []
  }, [activeView, streamClusters])

  const focusIdx =
    focusState.key === filterKey
      ? Math.min(focusState.idx, Math.max(0, activeList.length - 1))
      : 0
  const armedVote = focusState.key === filterKey ? focusState.armed : null

  // Keyboard shortcuts (W/S move, Q open, E save, A/D highlight vote + Space confirm, F search, R sync, ?)
  useEffect(() => {
    const setArmedVote = (
      updater:
        | ('up' | 'down' | null)
        | ((prev: 'up' | 'down' | null) => 'up' | 'down' | null)
    ) => {
      setFocusState((prev) => {
        const curIdx = prev.key === filterKey ? prev.idx : 0
        const curArmed = prev.key === filterKey ? prev.armed : null
        const nextArmed =
          typeof updater === 'function' ? updater(curArmed) : updater
        return { key: filterKey, idx: curIdx, armed: nextArmed }
      })
    }

    const moveFocus = (delta: number) => {
      setFocusState((prev) => {
        const curIdx = prev.key === filterKey ? prev.idx : 0
        const next = Math.max(0, Math.min(activeList.length - 1, curIdx + delta))
        document
          .getElementById(`story-card-${activeList[next]?.id}`)
          ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
        return { key: filterKey, idx: next, armed: null }
      })
    }

    const onKeyDown = (e: KeyboardEvent) => {
      const targetEl = e.target as HTMLElement | null
      const tag = targetEl?.tagName?.toLowerCase()
      if (
        tag === 'input' ||
        tag === 'textarea' ||
        tag === 'select' ||
        targetEl?.isContentEditable
      ) {
        if (e.key === 'Escape') {
          targetEl?.blur()
        }
        return
      }

      if (e.key === 'Escape') {
        if (e.defaultPrevented) return
        if (showShortcuts) {
          e.preventDefault()
          setShowShortcuts(false)
          return
        }
        if (sourceFilterOpen) {
          e.preventDefault()
          setSourceFilterOpen(false)
          return
        }
        if (armedVote) {
          e.preventDefault()
          setArmedVote(null)
          return
        }
      }

      if (
        showSettings ||
        showTopicCoach ||
        scoutModal.open ||
        (profile && !profile.onboardingCompleted)
      ) {
        return
      }

      if (e.key === '?') {
        e.preventDefault()
        setShowShortcuts((v) => !v)
        return
      }

      if (showShortcuts || sourceFilterOpen || readerCluster) return

      // Ignore modified combos except Shift+Q and '?'
      if (e.metaKey || e.ctrlKey || e.altKey) return

      // Never hijack Enter or Space when focus is on an interactive control (nav buttons, links, chips)
      if (
        (e.key === 'Enter' || e.key === ' ') &&
        targetEl?.closest('button, a, [role="button"], summary')
      ) {
        return
      }

      const key = e.key.toLowerCase()

      if (e.key === '/' || key === 'f') {
        e.preventDefault()
        const desktopInput = searchInputRef.current
        if (desktopInput && desktopInput.offsetParent !== null) {
          desktopInput.focus()
        } else {
          tabletSearchInputRef.current?.focus()
        }
        return
      }

      if (key === 'r') {
        e.preventDefault()
        void handleSyncNow()
        return
      }

      if (activeList.length === 0) return

      if (key === 's') {
        e.preventDefault()
        moveFocus(1)
      } else if (key === 'w') {
        e.preventDefault()
        moveFocus(-1)
      } else if (e.key === 'Q' && e.shiftKey) {
        const current = activeList[focusIdx]
        if (current) {
          e.preventDefault()
          window.open(current.canonicalUrl, '_blank', 'noopener,noreferrer')
        }
      } else if (e.key === 'Enter' || key === 'q') {
        const current = activeList[focusIdx]
        if (current) {
          e.preventDefault()
          setArmedVote(null)
          void handleOpenReader(current)
        }
      } else if (key === 'e') {
        const current = activeList[focusIdx]
        if (current) {
          e.preventDefault()
          void handleInteract(current.id, { toggleSaved: true })
        }
      } else if (key === 'a') {
        const current = activeList[focusIdx]
        if (current) {
          e.preventDefault()
          setArmedVote((prev) => (prev === 'up' ? null : 'up'))
        }
      } else if (key === 'd') {
        const current = activeList[focusIdx]
        if (current) {
          e.preventDefault()
          setArmedVote((prev) => (prev === 'down' ? null : 'down'))
        }
      } else if (e.key === ' ' && armedVote) {
        const current = activeList[focusIdx]
        if (current) {
          e.preventDefault()
          const choice = armedVote
          setArmedVote(null)
          if (choice === 'up') {
            void handleInteract(current.id, {
              feedback: current.feedback === 1 ? 0 : 1,
            })
          } else {
            void handleInteract(current.id, { feedback: -1 })
          }
        }
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    activeList,
    filterKey,
    focusIdx,
    armedVote,
    readerCluster,
    sourceFilterOpen,
    showSettings,
    showTopicCoach,
    scoutModal.open,
    showShortcuts,
    profile,
    handleOpenReader,
    handleInteract,
    handleSyncNow,
  ])

  const enabledTopics = useMemo(
    () => topics.filter((t) => t.enabled),
    [topics]
  )
  const topicColorById = useMemo(() => {
    const map = new Map<string, string | null>()
    for (const t of topics) map.set(t.id, t.color ?? null)
    return map
  }, [topics])
  const trialSourcesCount = useMemo(
    () => sources.filter((s) => s.status === 'trial').length,
    [sources]
  )
  const establishedSourcesCount = useMemo(
    () =>
      sources.filter((s) => s.status === 'pinned' || s.status === 'active')
        .length,
    [sources]
  )
  const activeSources = useMemo(
    () =>
      sources
        .filter(
          (s) =>
            s.status === 'pinned' ||
            s.status === 'active' ||
            s.status === 'trial'
        )
        .sort((a, b) => {
          const rank = { pinned: 0, active: 1, trial: 2, decayed: 3, muted: 4 }
          return rank[a.status] - rank[b.status] || a.name.localeCompare(b.name)
        }),
    [sources]
  )
  const activeSourcesCount = activeSources.length

  const channelCounts = useMemo(() => {
    const counts = new Map<ConnectorType, number>()
    for (const s of activeSources) {
      counts.set(s.connectorType, (counts.get(s.connectorType) ?? 0) + 1)
    }
    return counts
  }, [activeSources])

  const normalizedSourceSearch = sourceSearch.trim().toLowerCase()
  const filteredChannels = useMemo(() => {
    if (!normalizedSourceSearch) return CONNECTOR_CHANNELS
    return CONNECTOR_CHANNELS.filter(
      ([type, label]) =>
        label.toLowerCase().includes(normalizedSourceSearch) ||
        type.toLowerCase().includes(normalizedSourceSearch)
    )
  }, [normalizedSourceSearch])

  const filteredSources = useMemo(() => {
    if (!normalizedSourceSearch) return activeSources
    return activeSources.filter(
      (s) =>
        s.name.toLowerCase().includes(normalizedSourceSearch) ||
        s.connectorType.toLowerCase().includes(normalizedSourceSearch)
    )
  }, [activeSources, normalizedSourceSearch])

  const activeSourceFilterLabel = useMemo(() => {
    if (selectedSourceId) {
      return sources.find((s) => s.id === selectedSourceId)?.name || 'Source'
    }
    if (selectedConnector) {
      return (
        CONNECTOR_CHANNELS.find(([t]) => t === selectedConnector)?.[1] ||
        selectedConnector
      )
    }
    return null
  }, [selectedConnector, selectedSourceId, sources])

  if (authLocked) {
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 24,
          background: 'var(--bg-canvas)',
        }}
      >
        <form
          onSubmit={(e) => void handleAuthUnlock(e)}
          className="panel-card"
          style={{
            width: '100%',
            maxWidth: 360,
            padding: 24,
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Lock size={18} style={{ color: 'var(--ink-secondary)' }} />
            <h1 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 600 }}>
              Unlock Wirecut
            </h1>
          </div>
          <p
            style={{
              margin: 0,
              fontSize: '0.84rem',
              color: 'var(--ink-muted)',
              lineHeight: 1.45,
            }}
          >
            This instance is protected by <code>WIRECUT_PASSWORD</code>.
          </p>
          <input
            type="password"
            className="text-input"
            placeholder="Instance password"
            value={authPassword}
            onChange={(e) => setAuthPassword(e.target.value)}
            autoFocus
          />
          {authError && (
            <div style={{ fontSize: '0.8rem', color: '#e57373' }}>
              {authError}
            </div>
          )}
          <button
            type="submit"
            className="btn btn-primary"
            disabled={authSubmitting || !authPassword.trim()}
            style={{ width: '100%' }}
          >
            {authSubmitting ? 'Unlocking…' : 'Unlock'}
          </button>
        </form>
      </div>
    )
  }

  if (loadingInit || !profile) {
    if (initError && !loadingInit) {
      return (
        <div
          style={{
            minHeight: '100vh',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 24,
            background: 'var(--bg-canvas)',
          }}
        >
          <div
            className="panel-card"
            style={{
              width: '100%',
              maxWidth: 400,
              padding: 24,
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
            }}
          >
            <h1 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 600 }}>
              Unable to reach Wirecut
            </h1>
            <p
              style={{
                margin: 0,
                fontSize: '0.84rem',
                color: 'var(--ink-secondary)',
                lineHeight: 1.45,
              }}
            >
              {initError}
            </p>
            <div>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  setLoadingInit(true)
                  void loadBootstrap().finally(() => setLoadingInit(false))
                }}
              >
                <RefreshCw size={13} />
                <span>Retry</span>
              </button>
            </div>
          </div>
        </div>
      )
    }

    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: '1rem',
          color: 'var(--ink-muted)',
        }}
      >
        Loading Wirecut…
      </div>
    )
  }

  const activeTopicName = selectedTopicId
    ? topics.find((t) => t.id === selectedTopicId)?.name
    : null

  return (
    <div className="x-shell">
      {/* Left Navigation Rail (Locked) */}
      <aside className="x-left-rail" aria-label="Primary Navigation">
        <div className="x-left-rail-top">
          <button
            type="button"
            className="x-brand-btn"
            onClick={() => {
              setSelectedTopicId('')
              setActiveView('stream')
              scrollStreamToTop('smooth')
            }}
          >
            <span className="x-brand-icon">W</span>
            <span className="x-brand-name">Wirecut</span>
          </button>
          <div className="x-mobile-actions">
            <button
              type="button"
              className="icon-btn"
              title={`Switch to ${
                profile.uiPrefs.theme === 'dark' ? 'light' : 'dark'
              } theme`}
              aria-label={`Switch to ${
                profile.uiPrefs.theme === 'dark' ? 'light' : 'dark'
              } theme`}
              onClick={() => void toggleTheme()}
            >
              {profile.uiPrefs.theme === 'dark' ? (
                <Moon size={16} />
              ) : (
                <Sun size={16} />
              )}
            </button>
            <button
              type="button"
              className="icon-btn"
              title={`Switch to ${
                profile.uiPrefs.density === 'compact' ? 'standard' : 'compact'
              } density`}
              aria-label={`Switch to ${
                profile.uiPrefs.density === 'compact' ? 'standard' : 'compact'
              } density`}
              onClick={() => void toggleDensity()}
            >
              {profile.uiPrefs.density === 'compact' ? (
                <Rows3 size={16} />
              ) : (
                <List size={16} />
              )}
            </button>
            <button
              type="button"
              className="icon-btn"
              title="Sync feeds"
              aria-label="Sync feeds"
              disabled={syncing}
              onClick={() => void handleSyncNow()}
            >
              <RefreshCw size={16} className={syncing ? 'spin' : ''} />
            </button>
            <button
              type="button"
              className="icon-btn"
              title="Settings"
              aria-label="Settings"
              onClick={() => setShowSettings(true)}
            >
              <Settings size={16} />
            </button>
          </div>
        </div>

        <nav className="x-nav-list">
          <button
            id="nav-stream-btn"
            type="button"
            className={`x-nav-item ${activeView === 'stream' ? 'active' : ''}`}
            onClick={() => {
              setSelectedTopicId('')
              setActiveView('stream')
            }}
          >
            <Home size={20} strokeWidth={activeView === 'stream' ? 2.2 : 1.75} />
            <span>Stream</span>
          </button>

          <button
            id="nav-saved-btn"
            type="button"
            className={`x-nav-item ${activeView === 'saved' ? 'active' : ''}`}
            onClick={() => setActiveView('saved')}
          >
            <Bookmark size={20} strokeWidth={activeView === 'saved' ? 2.2 : 1.75} />
            <span>Bookmarks</span>
          </button>

          <button
            id="nav-topics-btn"
            type="button"
            className={`x-nav-item ${activeView === 'topics' ? 'active' : ''}`}
            onClick={() => setActiveView('topics')}
          >
            <SlidersHorizontal
              size={20}
              strokeWidth={activeView === 'topics' ? 2.2 : 1.75}
            />
            <span>Topics</span>
          </button>

          <button
            id="nav-sources-btn"
            type="button"
            className={`x-nav-item ${activeView === 'sources' ? 'active' : ''}`}
            onClick={() => setActiveView('sources')}
          >
            <Compass size={20} strokeWidth={activeView === 'sources' ? 2.2 : 1.75} />
            <span>Sources</span>
          </button>

          <button
            id="open-settings-btn"
            type="button"
            className="x-nav-item x-nav-item--desktop-only"
            onClick={() => setShowSettings(true)}
          >
            <Settings size={20} strokeWidth={1.75} />
            <span>Settings</span>
          </button>
        </nav>

        <button
          id="sync-now-btn"
          type="button"
          className="x-sync-cta"
          disabled={syncing}
          onClick={() => void handleSyncNow()}
          title="Poll all active & trial clean sources now (r)"
        >
          <RefreshCw size={16} className={syncing ? 'spin' : ''} />
          <span>{syncing ? 'Syncing…' : 'Sync Feed'}</span>
        </button>

        <div className="x-rail-footer">
          <div className="x-rail-controls">
            <button
              id="theme-toggle-btn"
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={toggleTheme}
              title={`Switch to ${
                profile.uiPrefs.theme === 'dark' ? 'light' : 'dark'
              } theme`}
            >
              {profile.uiPrefs.theme === 'dark' ? (
                <>
                  <Moon size={14} />
                  <span>Dark</span>
                </>
              ) : (
                <>
                  <Sun size={14} />
                  <span>Light</span>
                </>
              )}
            </button>

            <button
              id="density-toggle-btn"
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={toggleDensity}
            >
              {profile.uiPrefs.density === 'compact' ? (
                <Rows3 size={14} />
              ) : (
                <List size={14} />
              )}
              <span>
                {profile.uiPrefs.density === 'compact' ? 'Compact' : 'Standard'}
              </span>
            </button>
          </div>
        </div>
      </aside>

      {/* Center Timeline Column */}
      <main ref={centerColumnRef} className="x-center-column">
        <header className="x-sticky-header">
          <div className="x-page-bar">
            <div>
              <h1 className="x-page-title">
                {activeView === 'stream'
                  ? activeTopicName || 'Stream'
                  : activeView === 'saved'
                  ? 'Bookmarks'
                  : activeView === 'topics'
                  ? 'Topics & Mute Rules'
                  : 'Clean Sources'}
              </h1>
              {activeView !== 'stream' && (
                <div className="x-page-subtitle">
                  {activeView === 'saved'
                    ? `${streamClusters.length} saved`
                    : activeView === 'topics'
                    ? `${enabledTopics.length} active topics`
                    : `${establishedSourcesCount} active · ${trialSourcesCount} trial`}
                </div>
              )}
            </div>

            {activeView === 'stream' &&
              (stagedSummary.stagedClustersCount > 0 ||
                stagedSummary.stagedSourcesCount > 0) && (
                <button
                  id="flush-staged-header-btn"
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={flushingStaged}
                  onClick={() => void handleFlushStaged()}
                >
                  <Sparkles size={13} />
                  <span>
                    {flushingStaged
                      ? 'Loading…'
                      : stagedSummary.stagedClustersCount > 0
                      ? `Show ${stagedSummary.stagedClustersCount} new`
                      : `Activate ${stagedSummary.stagedSourcesCount} new ${
                          stagedSummary.stagedSourcesCount === 1
                            ? 'source'
                            : 'sources'
                        }`}
                  </span>
                </button>
              )}
          </div>

          {activeView === 'stream' && (
            <>
              <div className="x-tablet-filters">
                <div className="search-box x-tablet-search">
                  <Search size={14} strokeWidth={1.9} className="search-icon" />
                  <input
                    id="tablet-search-input"
                    ref={tabletSearchInputRef}
                    type="text"
                    className="search-input"
                    placeholder="Search stream…"
                    aria-label="Search stream"
                    value={searchQuery}
                    onChange={(e) => handleSearchInputChange(e.target.value)}
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      className="search-clear-btn"
                      onClick={() => setSearchQuery('')}
                      aria-label="Clear search"
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>

                {profile.onboardingCompleted && enabledTopics.length > 0 && (
                  <select
                    id="tablet-topic-select"
                    className={`select-input x-tablet-topic-select ${
                      selectedTopicId ? 'active' : ''
                    }`}
                    aria-label="Filter by topic"
                    value={selectedTopicId}
                    onChange={(e) => setSelectedTopicId(e.target.value)}
                  >
                    <option value="">All topics</option>
                    {enabledTopics.map((topic) => (
                      <option key={topic.id} value={topic.id}>
                        {topic.name}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="x-filter-strip">
                {/* Left Zone: Source & Topic Filters */}
                <div className="x-source-filter-zone" ref={sourcePopoverRef}>
                  <button
                    type="button"
                    className={`filter-chip ${
                      !selectedConnector &&
                      !selectedSourceId &&
                      !selectedContentKind
                        ? 'active'
                        : ''
                    }`}
                    aria-pressed={
                      !selectedConnector &&
                      !selectedSourceId &&
                      !selectedContentKind
                    }
                    onClick={() => {
                      setSelectedConnector('')
                      setSelectedSourceId('')
                      setSelectedContentKind('')
                      setSourceFilterOpen(false)
                    }}
                  >
                    All
                  </button>

                  <select
                    id="content-kind-filter-select"
                    className={`x-kind-select ${
                      selectedContentKind ? 'active' : ''
                    }`}
                    aria-label="Filter by content type"
                    value={selectedContentKind}
                    onChange={(e) =>
                      setSelectedContentKind(e.target.value as ContentKind | '')
                    }
                  >
                    <option value="">All types</option>
                    {ALL_CONTENT_KINDS.map((kind) => (
                      <option key={kind} value={kind}>
                        {CONTENT_KIND_META[kind].label}
                      </option>
                    ))}
                  </select>

                  <div className="x-filter-popover-wrap">
                    <button
                      id="source-filter-btn"
                      type="button"
                      className={`x-filter-trigger ${
                        activeSourceFilterLabel ? 'active' : ''
                      }`}
                      aria-expanded={sourceFilterOpen}
                      aria-haspopup="listbox"
                      onClick={() => {
                        setSourceFilterOpen((o) => !o)
                        setSourceSearch('')
                      }}
                    >
                      <ListFilter size={13} />
                      <span className="x-filter-trigger-label">
                        {activeSourceFilterLabel || 'Filter sources'}
                      </span>
                      <ChevronDown
                        size={13}
                        className={sourceFilterOpen ? 'rotated' : ''}
                      />
                    </button>

                    {activeSourceFilterLabel && (
                      <button
                        type="button"
                        className="x-filter-clear-btn"
                        title="Clear source filter"
                        aria-label="Clear source filter"
                        onClick={() => {
                          setSelectedConnector('')
                          setSelectedSourceId('')
                        }}
                      >
                        <X size={12} />
                      </button>
                    )}

                    {sourceFilterOpen && (
                      <div
                        className="x-source-popover"
                        role="dialog"
                        aria-label="Filter by source"
                      >
                        <div className="x-popover-search-wrap">
                          <Search size={13} className="x-popover-search-icon" />
                          <input
                            ref={sourceSearchInputRef}
                            type="text"
                            className="x-popover-search"
                            placeholder="Search channels or sources…"
                            value={sourceSearch}
                            onChange={(e) => setSourceSearch(e.target.value)}
                          />
                          {sourceSearch && (
                            <button
                              type="button"
                              className="x-popover-search-clear"
                              onClick={() => setSourceSearch('')}
                              aria-label="Clear search"
                            >
                              <X size={12} />
                            </button>
                          )}
                        </div>

                        <div className="x-popover-scroll">
                          {!normalizedSourceSearch && (
                            <button
                              type="button"
                              className={`x-popover-item ${
                                !selectedConnector && !selectedSourceId
                                  ? 'selected'
                                  : ''
                              }`}
                              onClick={() => {
                                setSelectedConnector('')
                                setSelectedSourceId('')
                                setSourceFilterOpen(false)
                              }}
                            >
                              <span className="x-popover-item-name">
                                All sources
                              </span>
                              <span className="x-popover-item-meta">
                                {activeSourcesCount}
                                {!selectedConnector && !selectedSourceId && (
                                  <Check size={13} />
                                )}
                              </span>
                            </button>
                          )}

                          {filteredChannels.length > 0 && (
                            <>
                              <div className="x-popover-section-label">
                                Channels
                              </div>
                              {filteredChannels.map(([type, label]) => {
                                const isSelected =
                                  selectedConnector === type && !selectedSourceId
                                const count = channelCounts.get(type) ?? 0
                                return (
                                  <button
                                    key={type}
                                    type="button"
                                    className={`x-popover-item ${
                                      isSelected ? 'selected' : ''
                                    }`}
                                    onClick={() => {
                                      setSelectedConnector(type)
                                      setSelectedSourceId('')
                                      setSourceFilterOpen(false)
                                    }}
                                  >
                                    <span className="x-popover-item-name">
                                      {label}
                                    </span>
                                    <span className="x-popover-item-meta">
                                      {count}
                                      {isSelected && <Check size={13} />}
                                    </span>
                                  </button>
                                )
                              })}
                            </>
                          )}

                          {filteredSources.length > 0 && (
                            <>
                              <div className="x-popover-section-label">
                                Sources ({filteredSources.length})
                              </div>
                              {filteredSources.map((src) => {
                                const isSelected = selectedSourceId === src.id
                                const channelLabel =
                                  CONNECTOR_CHANNELS.find(
                                    ([t]) => t === src.connectorType
                                  )?.[1] || src.connectorType
                                return (
                                  <button
                                    key={src.id}
                                    type="button"
                                    className={`x-popover-item ${
                                      isSelected ? 'selected' : ''
                                    }`}
                                    onClick={() => {
                                      setSelectedSourceId(src.id)
                                      setSelectedConnector('')
                                      setSourceFilterOpen(false)
                                    }}
                                  >
                                    <span className="x-popover-item-name">
                                      {src.name}
                                    </span>
                                    <span className="x-popover-item-meta">
                                      <span className="x-popover-tag">
                                        {channelLabel}
                                      </span>
                                      {isSelected && <Check size={13} />}
                                    </span>
                                  </button>
                                )
                              })}
                            </>
                          )}

                          {filteredChannels.length === 0 &&
                            filteredSources.length === 0 && (
                              <div className="x-popover-empty">
                                No matching sources
                              </div>
                            )}
                        </div>
                      </div>
                    )}
                  </div>

                  {selectedTopicId && (
                    <button
                      type="button"
                      className="filter-chip active"
                      onClick={() => setSelectedTopicId('')}
                      title="Clear topic filter"
                    >
                      {activeTopicName} ×
                    </button>
                  )}
                </div>

                {/* Right Zone: View State Toggles (Visually separated from Sources) */}
                <div
                  className="x-view-toggles"
                  role="group"
                  aria-label="Stream visibility toggles"
                >
                  <button
                    type="button"
                    className={`x-toggle-btn ${unreadOnly ? 'active' : ''}`}
                    aria-pressed={unreadOnly}
                    onClick={() => setUnreadOnly((u) => !u)}
                  >
                    Unread
                  </button>
                  <button
                    type="button"
                    className={`x-toggle-btn ${showGated ? 'active' : ''}`}
                    aria-pressed={showGated}
                    onClick={() => setShowGated((g) => !g)}
                    title="Include lower-relevance stories filtered by your adaptive gate"
                  >
                    Gated
                  </button>
                </div>
              </div>
            </>
          )}
        </header>

        {(activeView === 'stream' || activeView === 'saved') && (
          <div>

            {streamClusters.length > 0 ? (
              <>
                <div className="story-list">
                  {streamClusters.map((cluster, idx) => (
                    <StoryCard
                      key={cluster.id}
                      cluster={cluster}
                      focused={focusIdx === idx}
                      armedVote={focusIdx === idx ? armedVote : null}
                      topicColor={
                        cluster.primaryTopicId
                          ? topicColorById.get(cluster.primaryTopicId) ?? null
                          : null
                      }
                      onOpenReader={(c) => void handleOpenReader(c)}
                      onInteract={(id, act) => void handleInteract(id, act)}
                    />
                  ))}
                </div>

                {activeView === 'stream' && (
                  <div
                    ref={streamSentinelRef}
                    className={`x-stream-sentinel ${
                      loadingMoreStream ? 'loading' : ''
                    }`}
                  >
                    {loadingMoreStream ? (
                      <>
                        <RefreshCw size={13} className="spin" />
                        <span>Loading deeper stories…</span>
                      </>
                    ) : (
                      <span className="x-sentinel-dot" aria-hidden="true" />
                    )}
                  </div>
                )}
              </>
            ) : activeView === 'stream' &&
              (syncing || embeddingStatus.state === 'loading') ? (
              <div className="sf-coldstart-banner" role="status" aria-live="polite">
                <RefreshCw
                  size={16}
                  className="spin"
                  style={{ marginTop: 2, color: 'var(--ink-secondary)', flexShrink: 0 }}
                />
                <div>
                  <h3>
                    {embeddingStatus.state === 'loading'
                      ? 'Warming up local ONNX ranking model…'
                      : 'Fetching & ranking your initial feeds…'}
                  </h3>
                  <p>
                    {embeddingStatus.state === 'loading'
                      ? 'Downloading quantized EmbeddingGemma 2 weights once to your local cache. Stories will appear automatically in a few seconds.'
                      : 'Polling your clean sources and deduplicating cross-posted stories. Your stream will refresh automatically as soon as the first batch lands.'}
                  </p>
                </div>
              </div>
            ) : (
              <div className="caught-up-banner">
                <h2 className="caught-up-title">No matching posts</h2>
                <p className="caught-up-sub">
                  {activeView === 'saved'
                    ? 'Tap the Bookmark icon or press "E" on any story to save it here.'
                    : 'Try toggling Gated, clearing filters, or syncing fresh sources.'}
                </p>
              </div>
            )}
          </div>
        )}

        {activeView === 'topics' && (
          <div className="inner-pane">
            <TopicsAndRulesView
              topics={topics}
              profile={profile}
              onSaveTopic={async (input) => {
                const prevSingle = input.id
                  ? topics.find((t) => t.id === input.id) ?? null
                  : null
                if (input.id && input.enabled !== undefined) {
                  setTopics((prev) =>
                    prev.map((t) =>
                      t.id === input.id ? { ...t, enabled: Boolean(input.enabled) } : t
                    )
                  )
                  if (input.enabled === false && selectedTopicId === input.id) {
                    setSelectedTopicId('')
                  }
                }
                try {
                  const res = await api.saveTopic(input)
                  setTopics(res.topics)
                  setSources(res.sources)
                  if (res.stagedSummary) setStagedSummary(res.stagedSummary)
                  invalidateStreamCache()
                } catch (err) {
                  if (prevSingle) {
                    setTopics((prev) =>
                      prev.map((t) => (t.id === prevSingle.id ? prevSingle : t))
                    )
                  }
                  throw err
                }
              }}
              onUpdateTopicColor={async (id, color) => {
                const prevColor = topics.find((t) => t.id === id)?.color ?? null
                const seq = (colorUpdateSeqRef.current[id] ?? 0) + 1
                colorUpdateSeqRef.current[id] = seq
                setTopics((prev) =>
                  prev.map((t) => (t.id === id ? { ...t, color } : t))
                )
                try {
                  const res = await api.updateTopicColor(id, color)
                  if (colorUpdateSeqRef.current[id] === seq) {
                    setTopics(res.topics)
                  }
                } catch (err) {
                  if (colorUpdateSeqRef.current[id] === seq) {
                    setTopics((prev) =>
                      prev.map((t) =>
                        t.id === id ? { ...t, color: prevColor } : t
                      )
                    )
                  }
                  pushToast(
                    err instanceof Error
                      ? err.message
                      : 'Could not update topic color',
                    { variant: 'error' }
                  )
                }
              }}
              onDeleteTopic={async (id) => {
                const removed = topics.find((t) => t.id === id) ?? null
                setTopics((prev) => prev.filter((t) => t.id !== id))
                if (selectedTopicId === id) setSelectedTopicId('')
                try {
                  const res = await api.deleteTopic(id)
                  setTopics(res.topics)
                  if (res.sources) setSources(res.sources)
                  invalidateStreamCache()
                  pushToast('Topic deleted')
                } catch (err) {
                  if (removed) {
                    setTopics((prev) =>
                      prev.some((t) => t.id === removed.id)
                        ? prev
                        : [...prev, removed]
                    )
                  }
                  pushToast(
                    err instanceof Error ? err.message : 'Could not delete topic',
                    { variant: 'error' }
                  )
                  throw err
                }
              }}
              onSaveAntiInterests={async (antiInterestsText, mutedTerms) => {
                const res = await api.updateProfile({
                  antiInterestsText,
                  mutedTerms,
                })
                setProfile(res.profile)
                invalidateStreamCache()
              }}
              onScoutTopic={(topicId) =>
                setScoutModal({ open: true, topicId })
              }
              onOpenTopicCoach={() => setShowTopicCoach(true)}
            />
          </div>
        )}

        {activeView === 'sources' && (
          <div className="inner-pane">
            <SourcesManagerView
              sources={sources}
              topics={topics}
              onOpenScout={() => setScoutModal({ open: true, topicId: null })}
              onSourcesChanged={(nextSources, meta) => {
                setSources(nextSources)
                if (meta?.syncing) setSyncing(true)
                if (meta?.stagedSummary) setStagedSummary(meta.stagedSummary)
                if (
                  selectedSourceId &&
                  !nextSources.some((s) => s.id === selectedSourceId)
                ) {
                  setSelectedSourceId('')
                }
                invalidateStreamCache()
              }}
            />
          </div>
        )}
      </main>

      {/* Right Rail — Mirrors the Left Sidebar's Clean, Airy Product Craft */}
      <aside className="x-right-rail" aria-label="Search and Topics">
        <div className="search-box">
          <Search size={15} strokeWidth={1.9} className="search-icon" />
          <input
            id="global-search-input"
            ref={searchInputRef}
            type="text"
            className="search-input"
            placeholder="Search stream…"
            value={searchQuery}
            onChange={(e) => handleSearchInputChange(e.target.value)}
          />
          {searchQuery ? (
            <button
              type="button"
              className="search-clear-btn"
              onClick={() => setSearchQuery('')}
              aria-label="Clear search"
            >
              <X size={13} />
            </button>
          ) : (
            <kbd className="search-kbd" aria-hidden="true">
              /
            </kbd>
          )}
        </div>

        <section className="x-rail-section">
          <div className="x-rail-section-head">
            <h2 className="x-rail-section-title">Topics</h2>
            <button
              type="button"
              className="x-rail-section-action"
              onClick={() => setActiveView('topics')}
            >
              Edit
            </button>
          </div>

          <div className="x-topic-list">
            {profile.onboardingCompleted &&
              enabledTopics.map((topic) => {
                const palette = getTopicPalette(topic.name, topic.color)
                const isSelected =
                  activeView === 'stream' && selectedTopicId === topic.id
                return (
                  <button
                    key={topic.id}
                    type="button"
                    className={`x-topic-row ${isSelected ? 'active' : ''}`}
                    aria-pressed={isSelected}
                    onClick={() => {
                      setSelectedTopicId(isSelected ? '' : topic.id)
                      setActiveView('stream')
                    }}
                  >
                    <span className="x-topic-row-left">
                      <span
                        className="topic-dot"
                        style={{ backgroundColor: palette.dot }}
                      />
                      <span className="x-topic-row-name">{topic.name}</span>
                    </span>
                    {isSelected && <Check size={14} className="x-topic-check" />}
                  </button>
                )
              })}
          </div>
        </section>

        <div className="x-right-footer">
          <div className="x-status-line">
            <span
              className={`x-status-dot ${syncing ? 'syncing' : 'ready'}`}
              aria-hidden="true"
            />
            <span>
              {!profile.onboardingCompleted
                ? 'Choose topics to start'
                : syncing
                ? 'Syncing…'
                : profile.lastSyncAt
                ? (() => {
                    const rel = formatRelativeTime(profile.lastSyncAt)
                    return rel === 'now' ? 'Synced just now' : `Synced ${rel} ago`
                  })()
                : 'Sync queued'}
            </span>
            {profile.onboardingCompleted && (
              <>
                <span className="meta-sep">·</span>
                <span>{activeSourcesCount} sources</span>
              </>
            )}
          </div>

          <div className="x-footer-links">
            <button
              type="button"
              className="x-footer-link"
              onClick={() => setShowShortcuts(true)}
              title="Keyboard shortcuts (?)"
            >
              <Keyboard size={13} />
              <span>Shortcuts</span>
            </button>
            <a
              href={
                feedToken
                  ? `/feed.xml?token=${encodeURIComponent(feedToken)}`
                  : '/feed.xml'
              }
              target="_blank"
              rel="noopener noreferrer"
              className="x-footer-link"
              title="RSS 2.0 Feed"
            >
              <Rss size={12} />
              <span>RSS</span>
            </a>
          </div>
        </div>
      </aside>

      {readerCluster && (
        <ReaderDrawer
          cluster={readerCluster}
          article={readerArticle}
          loading={readerLoading}
          error={readerError}
          disableEscape={showShortcuts}
          topicColor={
            readerCluster.primaryTopicId
              ? topicColorById.get(readerCluster.primaryTopicId) ?? null
              : null
          }
          onClose={handleCloseReader}
          onRefreshExtract={() => void handleOpenReader(readerCluster, true)}
          onInteract={(id, act) => void handleInteract(id, act)}
        />
      )}

      {!profile.onboardingCompleted && (
        <OnboardingModal
          topics={topics}
          antiInterestsText={profile.antiInterestsText}
          onComplete={async (payload) => {
            const res = await api.completeOnboarding(payload)
            setProfile(res.profile)
            setTopics(res.topics)
            setSources(res.sources)
            setSyncing(Boolean(res.profile.syncInProgress))
            if (res.stagedSummary) setStagedSummary(res.stagedSummary)
            setSelectedTopicId('')
            invalidateStreamCache()
            await loadStream()
          }}
        />
      )}

      {showSettings && (
        <SettingsModal
          profile={profile}
          feedToken={feedToken}
          onClose={() => setShowSettings(false)}
          onProfileSynced={(nextProfile) => setProfile(nextProfile)}
          onRankingModelReset={() => {
            invalidateStreamCache()
            if (activeView === 'stream' || activeView === 'saved') {
              void loadStream()
            }
          }}
          onSave={async (patch) => {
            const res = await api.updateProfile(patch)
            setProfile(res.profile)
            invalidateStreamCache()
            if (activeView === 'stream' || activeView === 'saved') {
              await loadStream()
            }
          }}
        />
      )}

      {showTopicCoach && (
        <TopicCoachModal
          profile={profile}
          onClose={() => setShowTopicCoach(false)}
          onOpenSettings={() => setShowSettings(true)}
          onApplyProfile={async ({
            topics: draftedTopics,
            mergeAntiInterests,
            scoutAfter,
            scoutSteeringHint,
          }) => {
            const savedTopics: Topic[] = []
            let latestTopics = topics
            let latestSources = sources
            try {
              for (const item of draftedTopics) {
                const res = await api.saveTopic({
                  name: item.name,
                  description: item.description,
                  keywords: item.keywords,
                  lens: item.lens,
                  weight: item.weight,
                  enabled: true,
                })
                savedTopics.push(res.topic)
                latestTopics = res.topics
                latestSources = res.sources
                if (res.stagedSummary) setStagedSummary(res.stagedSummary)
              }
            } finally {
              if (savedTopics.length > 0) {
                setTopics(latestTopics)
                setSources(latestSources)
                invalidateStreamCache()
              }
            }

            if (mergeAntiInterests.length > 0) {
              const existingParts = profile.antiInterestsText
                .split(/[\n,;]+/)
                .map((s) => s.trim())
                .filter(Boolean)
              const existingLower = new Set(
                existingParts.map((s) => s.toLowerCase())
              )
              const extras = mergeAntiInterests.filter(
                (s) => !existingLower.has(s.toLowerCase())
              )
              if (extras.length > 0) {
                const nextAnti = [...existingParts, ...extras].join(', ')
                const profRes = await api.updateProfile({
                  antiInterestsText: nextAnti,
                })
                setProfile(profRes.profile)
              }
            }

            pushToast(
              `Saved ${savedTopics.length} topic${savedTopics.length === 1 ? '' : 's'} from AI Topic Helper`
            )

            if (scoutAfter) {
              setScoutModal({
                open: true,
                topicId: savedTopics.length === 1 ? savedTopics[0].id : null,
                steeringNote: scoutSteeringHint,
              })
            }
            return savedTopics
          }}
        />
      )}

      {scoutModal.open && (
        <SourceScoutModal
          profile={profile}
          topics={topics}
          initialTopicId={scoutModal.topicId}
          initialSteeringNote={scoutModal.steeringNote}
          onClose={() => setScoutModal({ open: false, topicId: null })}
          onOpenSettings={() => setShowSettings(true)}
          onProfileUpdated={(nextProfile) => {
            setProfile(nextProfile)
            pushToast(
              `Saved default model: ${nextProfile.llmConfig.model || nextProfile.llmConfig.provider}`
            )
          }}
          onSourcesApplied={(nextSources, { addedCount, mutedCount, syncing: isSyncing }) => {
            setSources(nextSources)
            if (isSyncing) setSyncing(true)
            invalidateStreamCache()
            const parts = [
              `Added ${addedCount} verified source${addedCount === 1 ? '' : 's'} (syncing now)`,
            ]
            if (mutedCount > 0) {
              parts.push(
                `muted ${mutedCount} broad firehose${mutedCount === 1 ? '' : 's'}`
              )
            }
            pushToast(parts.join(' · '))
          }}
        />
      )}

      {showShortcuts && (
        <KeyboardShortcutsModal onClose={() => setShowShortcuts(false)} />
      )}

      <ToastBar toasts={toasts} onDismiss={dismissToast} />
    </div>
  )
}
