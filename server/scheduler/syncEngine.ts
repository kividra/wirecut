import {
  CROSS_ENCODER_BG_MAX_PAIRS,
  SYNC_INTERVAL_MINUTES,
} from '../../shared/constants.ts'
import { fetchFromConnector } from '../connectors/community.ts'
import type { AppDatabase } from '../db/database.ts'
import { generateBriefingEdition } from '../llm/adapter.ts'
import { ingestSourceItems } from '../pipeline/clusterer.ts'
import { runAutonomousDiscovery } from '../pipeline/discovery.ts'
import {
  runCrossEncoderBackgroundPass,
  scheduleRecomputeClusterScores,
} from '../pipeline/ranker.ts'
import { backfillMissingSnippets } from '../reader/extractor.ts'

const ACTIVE_SESSION_WINDOW_MS = 3 * 60 * 1000
const SCHEDULER_TICK_MS = 20 * 1000
const DISCOVERY_TRICKLE_INTERVAL_MS = 15 * 60 * 1000
const SOURCE_FETCH_CONCURRENCY = 6
const SNIPPET_BACKFILL_BATCH = 16
const COLD_START_CE_PAIRS_PER_TOPIC = 5
const COLD_START_CE_TOTAL_CAP = 12

export interface SyncRunSummary {
  sourcesChecked: number
  sourcesSucceeded: number
  newItems: number
  clustersRanked: number
  discoveredSources: number
  durationMs: number
  briefingGenerated: boolean
}

export class SyncEngine {
  private readonly appDb: AppDatabase
  private timer: NodeJS.Timeout | null = null
  private lastScheduledSlot: string | null = null
  private lastHeartbeatMs = 0
  private lastDiscoveryMs = 0
  private pendingFullSync = false
  private pendingStaged = true
  private pendingForceBriefing = false
  private pendingRunDiscovery = false
  private readonly pendingSourceIds = new Set<string>()

  constructor(appDb: AppDatabase) {
    this.appDb = appDb
  }

  public recordHeartbeat(): void {
    this.lastHeartbeatMs = Date.now()
  }

  public isUserSessionActive(): boolean {
    return Date.now() - this.lastHeartbeatMs < ACTIVE_SESSION_WINDOW_MS
  }

  public startBackgroundLoop(): void {
    if (this.timer) return

    const profile = this.appDb.getProfile()
    if (profile.onboardingCompleted) {
      const existingCount = (
        this.appDb.db
          .prepare('SELECT COUNT(*) as c FROM clusters')
          .get() as { c: number }
      ).c

      if (existingCount === 0) {
        void this.runSync({
          generateBriefingIfEmpty: true,
          staged: false,
          runDiscovery: true,
        }).catch((err) => {
          console.error('[Wirecut] Initial background sync error:', err)
        })
      } else {
        // Ensure existing clusters are semantically scored on boot, then run Cross-Encoder in background
        void scheduleRecomputeClusterScores(this.appDb)
          .then(() =>
            runCrossEncoderBackgroundPass(this.appDb, CROSS_ENCODER_BG_MAX_PAIRS)
          )
          .catch((err) => {
            console.error('[Wirecut] Boot semantic scoring error:', err)
          })
      }
    }

    // Fast background loop while app is open
    this.timer = setInterval(() => {
      void this.tick().catch((err) => {
        console.error('[Wirecut] Background scheduler tick error:', err)
      })
    }, SCHEDULER_TICK_MS)
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.pendingFullSync = false
    this.pendingSourceIds.clear()
  }

  private async tick(): Promise<void> {
    if (this.appDb.syncInProgress) return
    // Only run background collection & discovery while the application UI is actively open
    if (!this.isUserSessionActive()) return

    try {
      const profile = this.appDb.getProfile()
      if (!profile.onboardingCompleted) return
      const intervalMin = Math.max(
        SYNC_INTERVAL_MINUTES.min,
        profile.briefingSchedule?.syncIntervalMinutes ||
          SYNC_INTERVAL_MINUTES.default
      )
      const lastSyncMs = profile.lastSyncAt
        ? new Date(profile.lastSyncAt).getTime()
        : 0

      const now = new Date()
      const localDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(
        2,
        '0'
      )}-${String(now.getDate()).padStart(2, '0')}`
      const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(
        now.getMinutes()
      ).padStart(2, '0')}`
      const slotKey = `${localDate}-${hhmm}`
      const shouldGenerateScheduledBriefing =
        (profile.briefingSchedule?.briefingTimes ?? []).includes(hhmm) &&
        this.lastScheduledSlot !== slotKey

      if (shouldGenerateScheduledBriefing) {
        this.lastScheduledSlot = slotKey
        await this.runSync({
          staged: true,
          runDiscovery: true,
          forceBriefing: true,
        })
        return
      }

      if (Date.now() - lastSyncMs >= intervalMin * 60 * 1000) {
        await this.runSync({
          staged: true,
          runDiscovery: true,
        })
      } else if (
        Date.now() - this.lastDiscoveryMs >= DISCOVERY_TRICKLE_INTERVAL_MS
      ) {
        await this.runBackgroundDiscoveryPass()
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!msg.includes('database is not open')) {
        console.error('[Wirecut] Scheduler tick failed:', err)
      }
    }
  }

  public async runBackgroundDiscoveryPass(): Promise<number> {
    if (this.appDb.syncInProgress) return 0
    this.appDb.syncInProgress = true
    try {
      this.lastDiscoveryMs = Date.now()
      const disc = await runAutonomousDiscovery(this.appDb, {
        staged: true,
      })
      if (disc.addedSources.length > 0) {
        await this.fetchSourcesList(disc.addedSources, true)
        await scheduleRecomputeClusterScores(this.appDb)
      }
      return disc.addedSources.length
    } finally {
      this.appDb.syncInProgress = false
      this.drainPendingSync()
    }
  }

  private drainPendingSync(): void {
    if (this.appDb.syncInProgress) return
    if (!this.pendingFullSync && this.pendingSourceIds.size === 0) return

    const runFull = this.pendingFullSync
    const ids = Array.from(this.pendingSourceIds)
    const staged = this.pendingStaged
    const forceBriefing = this.pendingForceBriefing
    const runDiscovery = this.pendingRunDiscovery

    this.pendingFullSync = false
    this.pendingStaged = true
    this.pendingForceBriefing = false
    this.pendingRunDiscovery = false
    this.pendingSourceIds.clear()

    void this.runSync({
      sourceIds: runFull ? undefined : ids,
      staged,
      forceBriefing,
      runDiscovery,
    }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err)
      if (!msg.includes('database is not open')) {
        console.error('[Wirecut] Queued follow-up sync error:', err)
      }
    })
  }

  private async fetchSourcesList(
    sources: ReturnType<AppDatabase['getFetchableSources']>,
    staged: boolean
  ): Promise<{ sourcesSucceeded: number; newItems: number }> {
    let sourcesSucceeded = 0
    let newItems = 0

    for (let i = 0; i < sources.length; i += SOURCE_FETCH_CONCURRENCY) {
      const slice = sources.slice(i, i + SOURCE_FETCH_CONCURRENCY)
      await Promise.all(
        slice.map(async (source) => {
          const t0 = Date.now()
          try {
            const res = await fetchFromConnector(source)
            const latencyMs = Date.now() - t0

            let inserted = 0
            if (!res.notModified && res.items.length > 0) {
              const ing = ingestSourceItems(this.appDb, source, res.items, {
                staged,
              })
              inserted = ing.insertedItems
            }

            this.appDb.recordSourceSyncResult(source.id, {
              ok: true,
              newItemsCount: inserted,
              etag: res.etag,
              lastModified: res.lastModified,
              latencyMs,
            })

            sourcesSucceeded += 1
            newItems += inserted
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            this.appDb.recordSourceSyncResult(source.id, {
              ok: false,
              newItemsCount: 0,
              latencyMs: Date.now() - t0,
              error: msg,
            })
          }
        })
      )
    }

    return { sourcesSucceeded, newItems }
  }

  public async runSync(
    opts: {
      forceBriefing?: boolean
      generateBriefingIfEmpty?: boolean
      sourceIds?: string[]
      staged?: boolean
      runDiscovery?: boolean
    } = {}
  ): Promise<SyncRunSummary> {
    if (this.appDb.syncInProgress) {
      // Queue follow-up sync so user-added sources, scout applies, and manual syncs never silently no-op
      if (opts.sourceIds && opts.sourceIds.length > 0) {
        for (const id of opts.sourceIds) this.pendingSourceIds.add(id)
      } else {
        this.pendingFullSync = true
      }
      if (opts.staged === false) this.pendingStaged = false
      if (opts.forceBriefing) this.pendingForceBriefing = true
      if (opts.runDiscovery) this.pendingRunDiscovery = true
      return {
        sourcesChecked: 0,
        sourcesSucceeded: 0,
        newItems: 0,
        clustersRanked: 0,
        discoveredSources: 0,
        durationMs: 0,
        briefingGenerated: false,
      }
    }

    const startMs = Date.now()
    const staged = opts.staged ?? false
    this.appDb.syncInProgress = true

    try {
      const allFetchable = this.appDb.getFetchableSources()
      const sources = opts.sourceIds
        ? allFetchable.filter((s) => opts.sourceIds!.includes(s.id))
        : allFetchable

      const firstPass = await this.fetchSourcesList(sources, staged)
      let clustersRanked = await scheduleRecomputeClusterScores(this.appDb)

      let discoveredSources = 0
      if (opts.runDiscovery) {
        this.lastDiscoveryMs = Date.now()
        const disc = await runAutonomousDiscovery(this.appDb, {
          staged,
        })
        discoveredSources = disc.addedSources.length
        if (disc.addedSources.length > 0) {
          const secondPass = await this.fetchSourcesList(
            disc.addedSources,
            staged
          )
          firstPass.sourcesSucceeded += secondPass.sourcesSucceeded
          firstPass.newItems += secondPass.newItems
          clustersRanked = await scheduleRecomputeClusterScores(this.appDb)
        }
      }

      const backfilled = await backfillMissingSnippets(
        this.appDb,
        SNIPPET_BACKFILL_BATCH
      ).catch(() => 0)
      if (backfilled > 0) {
        clustersRanked = await scheduleRecomputeClusterScores(this.appDb)
      }

      this.appDb.updateProfile({ lastSyncAt: new Date().toISOString() })
      // Run a fast synchronous top-K Cross-Encoder pass on fresh non-staged syncs so
      // cold-start clickbait/drama headlines are demoted before the first screen renders,
      // then continue deeper candidates in the background.
      if (!staged && firstPass.newItems > 0) {
        await runCrossEncoderBackgroundPass(
          this.appDb,
          COLD_START_CE_PAIRS_PER_TOPIC,
          COLD_START_CE_TOTAL_CAP
        ).catch(() => null)
      }
      void runCrossEncoderBackgroundPass(
        this.appDb,
        CROSS_ENCODER_BG_MAX_PAIRS
      ).catch(() => null)

      let briefingGenerated = false
      const hasBriefing = Boolean(this.appDb.getLatestBriefing())
      if (
        opts.forceBriefing ||
        (!staged && opts.generateBriefingIfEmpty && !hasBriefing && clustersRanked > 0)
      ) {
        await generateBriefingEdition(this.appDb, { includeStaged: staged })
        briefingGenerated = true
      }

      return {
        sourcesChecked: sources.length + discoveredSources,
        sourcesSucceeded: firstPass.sourcesSucceeded,
        newItems: firstPass.newItems,
        clustersRanked,
        discoveredSources,
        durationMs: Date.now() - startMs,
        briefingGenerated,
      }
    } finally {
      this.appDb.syncInProgress = false
      this.drainPendingSync()
    }
  }
}
