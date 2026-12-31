import { fetchFromConnector } from '../connectors/community.ts'
import type { AppDatabase } from '../db/database.ts'
import { generateBriefingEdition } from '../llm/adapter.ts'
import { ingestSourceItems } from '../pipeline/clusterer.ts'
import { runAutonomousDiscovery } from '../pipeline/discovery.ts'
import {
  recomputeAllClusterScores,
  runCrossEncoderBackgroundPass,
} from '../pipeline/ranker.ts'
import { backfillMissingSnippets } from '../reader/extractor.ts'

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

  constructor(appDb: AppDatabase) {
    this.appDb = appDb
  }

  public recordHeartbeat(): void {
    this.lastHeartbeatMs = Date.now()
  }

  public isUserSessionActive(): boolean {
    return Date.now() - this.lastHeartbeatMs < 3 * 60 * 1000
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
        void recomputeAllClusterScores(this.appDb)
          .then(() => runCrossEncoderBackgroundPass(this.appDb, 40))
          .catch((err) => {
            console.error('[Wirecut] Boot semantic scoring error:', err)
          })
      }
    }

    // Fast 20s background loop while app is open
    this.timer = setInterval(() => {
      void this.tick()
    }, 20 * 1000)
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  private async tick(): Promise<void> {
    if (this.appDb.syncInProgress) return
    // Only run background collection & discovery while the application UI is actively open
    if (!this.isUserSessionActive()) return

    const profile = this.appDb.getProfile()
    if (!profile.onboardingCompleted) return
    const intervalMin = Math.max(
      5,
      profile.briefingSchedule?.syncIntervalMinutes || 30
    )
    const lastSyncMs = profile.lastSyncAt
      ? new Date(profile.lastSyncAt).getTime()
      : 0

    const now = new Date()
    const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(
      now.getMinutes()
    ).padStart(2, '0')}`
    const slotKey = `${now.toISOString().slice(0, 10)}-${hhmm}`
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
    } else if (Date.now() - this.lastDiscoveryMs >= 15 * 60 * 1000) {
      // Lightweight discovery trickle throttled to at most once every 15 minutes while app is open
      await this.runBackgroundDiscoveryPass()
    }
  }

  public async runBackgroundDiscoveryPass(): Promise<number> {
    if (this.appDb.syncInProgress) return 0
    this.appDb.syncInProgress = true
    try {
      this.lastDiscoveryMs = Date.now()
      const disc = await runAutonomousDiscovery(this.appDb, {
        staged: true,
        maxNew: 3,
        maxDomainsToProbe: 4,
      })
      if (disc.addedSources.length > 0) {
        await this.fetchSourcesList(disc.addedSources, true)
        await recomputeAllClusterScores(this.appDb)
      }
      return disc.addedSources.length
    } finally {
      this.appDb.syncInProgress = false
    }
  }

  private async fetchSourcesList(
    sources: ReturnType<AppDatabase['getFetchableSources']>,
    staged: boolean
  ): Promise<{ sourcesSucceeded: number; newItems: number }> {
    let sourcesSucceeded = 0
    let newItems = 0

    const concurrency = 6
    for (let i = 0; i < sources.length; i += concurrency) {
      const slice = sources.slice(i, i + concurrency)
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
      let clustersRanked = await recomputeAllClusterScores(this.appDb)

      let discoveredSources = 0
      if (opts.runDiscovery) {
        this.lastDiscoveryMs = Date.now()
        const disc = await runAutonomousDiscovery(this.appDb, {
          staged,
          maxNew: 3,
        })
        discoveredSources = disc.addedSources.length
        if (disc.addedSources.length > 0) {
          const secondPass = await this.fetchSourcesList(
            disc.addedSources,
            staged
          )
          firstPass.sourcesSucceeded += secondPass.sourcesSucceeded
          firstPass.newItems += secondPass.newItems
          clustersRanked = await recomputeAllClusterScores(this.appDb)
        }
      }

      const backfilled = await backfillMissingSnippets(this.appDb, 16).catch(
        () => 0
      )
      if (backfilled > 0) {
        clustersRanked = await recomputeAllClusterScores(this.appDb)
      }

      this.appDb.updateProfile({ lastSyncAt: new Date().toISOString() })
      // Run a fast synchronous top-K Cross-Encoder pass on fresh non-staged syncs so
      // cold-start clickbait/drama headlines are demoted before the first screen renders,
      // then continue deeper candidates in the background.
      if (!staged && firstPass.newItems > 0) {
        await runCrossEncoderBackgroundPass(this.appDb, 5, 12).catch(() => null)
      }
      void runCrossEncoderBackgroundPass(this.appDb, 40)

      let briefingGenerated = false
      const hasBriefing = Boolean(this.appDb.getLatestBriefing())
      if (
        opts.forceBriefing ||
        (!staged && opts.generateBriefingIfEmpty && !hasBriefing && clustersRanked > 0)
      ) {
        await generateBriefingEdition(this.appDb)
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
    }
  }
}
