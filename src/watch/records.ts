import { readdirSync } from 'node:fs'
import { isPlatform, PLATFORMS, type Platform } from '../core/core.ts'
import { openLedger, type EntryState } from '../core/ledger.ts'
import { statePath } from '../core/store.ts'
import { librarySummary, openLibrary, type LibraryPlatformRecord, type LibraryStatus, type LibraryTrack } from './library.ts'

type RecordStatus = Exclude<LibraryStatus, 'uncertain'> | 'unmatched' | 'skipped'
type Version = Pick<LibraryPlatformRecord, 'title' | 'artist' | 'album'>
type Coverage = Record<Platform, RecordStatus | null>
type SyncRecord = Version & {
  id: string
  from: Platform | null
  to: Platform | null
  sourceId: string | null
  coverage: Coverage
  target: Version | null
  status: RecordStatus
  updatedAt: number
}

function versionOf({ title, artist, album }: Version): Version {
  return { title, artist, album }
}

function statusOf(status: LibraryStatus | EntryState): RecordStatus {
  if (status === 'confirmed') return 'synced'
  if (status === 'uncertain') return 'unmatched'
  return status
}

function coverageOf(track?: LibraryTrack): Coverage {
  const coverage: Coverage = { netease: null, qq: null, soda: null }
  for (const platform of PLATFORMS) {
    const record = track?.platforms[platform]
    if (record) coverage[platform] = statusOf(record.status)
  }
  return coverage
}

function trackKey(platform: Platform, id: string, accountId?: string): string {
  return JSON.stringify([platform, id, accountId])
}

function ledgerScopes(): string[] {
  try {
    return readdirSync(statePath('ledgers'), { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^[a-f0-9]{32}\.json$/.test(entry.name))
      .map((entry) => entry.name.slice(0, -5))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
}

/** Read-only display projection. Never return full ledger, library, or account objects. */
export function readSyncRecords() {
  const library = openLibrary()
  const { byPlatform } = librarySummary(library)
  let total = library.tracks.length
  type IndexedTrack = { track: LibraryTrack; version: LibraryPlatformRecord }
  const index = new Map<string, IndexedTrack>()
  const legacyTargets = new Map<string, IndexedTrack | null>()
  const legacyKey = (platform: Platform, status: string, updatedAt: number, version: Version) =>
    JSON.stringify([platform, status, updatedAt, version.title, version.artist, version.album])
  for (const track of library.tracks) {
    for (const platform of PLATFORMS) {
      const version = track.platforms[platform]
      if (!version) continue
      const indexed = { track, version }
      index.set(trackKey(platform, version.trackId, version.accountId), indexed)
      if (version.status === 'present' || version.status === 'uncertain') {
        const key = legacyKey(platform, statusOf(version.status), version.updatedAt, version)
        legacyTargets.set(key, legacyTargets.has(key) ? null : indexed)
      }
    }
  }
  const find = (platform: Platform | null, id: string, accountId?: string) => platform && (
    index.get(trackKey(platform, id, accountId)) ?? index.get(trackKey(platform, id))
  )
  const records: SyncRecord[] = []
  const ledgerRows = new Set<string>()
  const represented = new Set<LibraryTrack>()
  const linkedTracks = new Map<LibraryTrack, LibraryTrack>()
  function root(track: LibraryTrack): LibraryTrack {
    let parent = linkedTracks.get(track)
    while (parent) {
      const grandparent = linkedTracks.get(parent)
      if (grandparent) linkedTracks.set(track, grandparent)
      track = parent
      parent = grandparent
    }
    return track
  }
  function represent(source?: LibraryTrack, target?: LibraryTrack): Coverage {
    if (source) represented.add(source)
    if (target) represented.add(target)
    if (source && target) {
      const a = root(source)
      const b = root(target)
      if (a !== b) {
        linkedTracks.set(b, a)
        total -= 1
      }
    }
    const coverage = coverageOf(source)
    for (const platform of PLATFORMS) {
      const version = target?.platforms[platform]
      if (coverage[platform] === null && version) coverage[platform] = statusOf(version.status)
    }
    return coverage
  }
  for (const scope of ledgerScopes()) {
    const ledger = openLedger(scope)
    const from = ledger.source?.platform ?? ''
    const to = ledger.target?.platform ?? ''
    // Legacy ledgers may lack party metadata; do not guess a direction or join tracks across accounts.
    const src = isPlatform(from) ? from : null
    const dst = isPlatform(to) ? to : null
    for (const entry of Object.values(ledger.entries)) {
      const source = find(src, entry.sourceId, ledger.source?.accountId)
      const target = find(dst, entry.targetRef.id, ledger.target?.accountId)
      const track = (source || target)?.track
      const coverage = represent(source ? source.track : undefined, target ? target.track : undefined)
      const status = statusOf(entry.state)
      if (src && source) coverage[src] = statusOf(source.version.status)
      if (dst) coverage[dst] = statusOf(target && target.version.updatedAt > entry.updatedAt ? target.version.status : entry.state)
      const id = `sync:${scope}:${entry.sourceId}`
      ledgerRows.add(id)
      records.push({
        ...(source ? versionOf(source.version) : track ? versionOf(track) : { title: '曲目信息暂不可用', artist: '', album: '' }),
        id,
        from: src,
        to: dst,
        sourceId: entry.sourceId,
        coverage,
        target: target ? versionOf(target.version) : null,
        status,
        updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
      })
    }
  }
  for (const track of library.tracks) {
    for (const direction of track.directions ?? []) {
      const { scope, sourceId, from, to, status, target, updatedAt } = direction
      const id = `sync:${scope}:${sourceId}`
      if (ledgerRows.has(id)) continue
      // Older direction rows have no target ID. Only use a unique observation with the same
      // platform, metadata, outcome and timestamp; do not collapse ambiguous matches.
      const match = target?.id ? find(to, target.id, target.accountId)
        : target && legacyTargets.get(legacyKey(to, status, updatedAt, target))
      const coverage = represent(track, match?.track)
      if (match) coverage[to] = statusOf(match.version.status)
      records.push({ ...versionOf(track), id, from, to, sourceId, status,
        coverage, target: target ? versionOf(target) : null, updatedAt })
    }
  }
  // All directions must be considered before adding standalone rows: the target can sort before its source.
  for (const track of library.tracks) {
    if (represented.has(track)) continue
    const versions = Object.values(track.platforms)
    // Prefer the latest outcome for a library-only row (a source observation is not a sync outcome).
    const latest = versions.filter((version) => version.status !== 'present').sort((a, b) => b.updatedAt - a.updatedAt)[0]
    records.push({
      ...versionOf(track),
      id: `library:${track.key}`,
      from: null,
      to: null,
      sourceId: null,
      coverage: coverageOf(track),
      target: latest ? versionOf(latest) : null,
      status: latest ? statusOf(latest.status) : 'present',
      updatedAt: Math.max(track.firstSeenAt, ...versions.map((version) => version.updatedAt)),
    })
  }
  records.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
  return { records, library: { total, byPlatform } }
}
