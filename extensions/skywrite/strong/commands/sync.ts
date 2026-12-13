import * as path from 'node:path'
import { Command, CommandResult, Flag } from '@skywrite/commands'
import type { CommandArgs, CommandDescription, InferParams } from '@skywrite/commands'
import { parseCsv, stringifyCsv } from '@skywrite/core/csv'
import { exists, outputFile, readTextFile } from '@skywrite/core/fs'
import { localized, StrongApiError } from '../lib/api.ts'
import type { Cell, CellSetGroup, Feed, WorkoutLog } from '../lib/api.ts'
import { openStrongFeed, StrongSignInRequired, withStrongLock } from '../lib/session.ts'

// Workout history is an append log: workouts.csv is the chronological
// log itself (no snapshots — the notebook git already versions data/),
// sync-state.json carries the change-feed cursor + exercise-name map,
// and a normal run pulls only what changed since the stored cursor.

const params = {
  full: Flag.bool('Rebuild the CSV from a complete history walk instead of resuming the cursor', {
    default: false,
  }),
}

type Params = InferParams<typeof params>

type SyncState = { schema: 1; continuation: string; measurements: Record<string, string> }

// ── CSV flattening ──────────────────────────────────────────────────

const CSV_FIELDS = [
  'start',
  'end',
  'timezone',
  'workout',
  'exercise',
  'setOrder',
  'equipment',
  'kg',
  'reps',
  'seconds',
  'distance',
  'rpe',
  'rest',
  'note',
  'workoutId',
]

/** parseCsv is line-based, so every field must stay newline-free for the file to round-trip. */
const oneLine = (s: string): string => s.replace(/\s*\r?\n\s*/g, ' / ')

// Strong workout cell types include REPS, BARBELL_WEIGHT,
// DUMBBELL_WEIGHT, OTHER_WEIGHT, WEIGHTED_BODYWEIGHT, RPE, REST_TIMER, NOTE,
// DURATION, DISTANCE. Weights are kg at full float precision. Unknown future
// types are ignored rather than guessed at.
function cellColumns(cells: Cell[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const { cellType, value } of cells) {
    if (value == null) continue
    if (cellType.endsWith('_WEIGHT')) {
      out.kg = value
      // barbell | dumbbell | other | weighted_bodyweight — a dumbbell weight
      // is one hand's, which volume math needs to know.
      out.equipment = cellType.slice(0, -'_WEIGHT'.length).toLowerCase()
    } else if (cellType === 'REPS') out.reps = value
    else if (cellType === 'NOTE') out.note = oneLine(value)
    else if (cellType === 'RPE') out.rpe = value
    else if (cellType === 'REST_TIMER') out.rest = value
    else if (cellType === 'DURATION') out.seconds = value
    else if (cellType === 'DISTANCE') out.distance = value
  }
  return out
}

/** One row per completed set. isCompleted === false is planned-but-skipped in the app. */
function workoutRows(log: WorkoutLog, exerciseName: (group: CellSetGroup) => string): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = []
  for (const group of log._embedded?.cellSetGroup ?? []) {
    const exercise = oneLine(exerciseName(group))
    let setOrder = 0
    for (const set of group.cellSets ?? []) {
      if (set.isCompleted === false) continue
      const cols = cellColumns(set.cells ?? [])
      // A rest-only cell set is the timer between sets, not a set — it rides
      // the preceding work row's rest column instead of becoming a row.
      if (cols.rest && !cols.reps && !cols.kg && !cols.seconds && !cols.distance && !cols.note) {
        const prev = rows.at(-1)
        if (prev) prev.rest = cols.rest
        continue
      }
      setOrder++
      rows.push({
        start: log.startDate ?? '',
        end: log.endDate ?? '',
        timezone: log.timezoneId ?? '',
        workout: oneLine(localized(log.name)),
        exercise,
        setOrder,
        equipment: '',
        kg: '',
        reps: '',
        seconds: '',
        distance: '',
        rpe: '',
        rest: '',
        note: '',
        ...cols,
        workoutId: log.id,
      })
    }
  }
  return rows
}

const isSession = (log: WorkoutLog): boolean => log.logType === 'WORKOUT' && Boolean(log.startDate)
const byStart = (a: { start?: unknown }, b: { start?: unknown }) =>
  String(a.start ?? '').localeCompare(String(b.start ?? ''))

// ── Sync state ──────────────────────────────────────────────────────

async function readState(file: string): Promise<SyncState | null> {
  if (!(await exists(file))) return null
  try {
    const state = JSON.parse(await readTextFile(file))
    return state?.schema === 1 && typeof state.continuation === 'string' ? state : null
  } catch {
    return null
  }
}

/** Merge feed-embedded exercise names over the cached map (renames win, stale ids linger harmlessly). */
function mergedMeasurements(state: SyncState | null, feed: Feed): Record<string, string> {
  return { ...(state?.measurements ?? {}), ...Object.fromEntries(feed.measurements) }
}

function exerciseNamer(measurements: Record<string, string>): (group: CellSetGroup) => string {
  return (group) => {
    const id = group._links?.measurement?.href?.split('/').at(-1)
    return (id && measurements[id]) || id || ''
  }
}

// ── Command ─────────────────────────────────────────────────────────

export default class DataStrongSyncTask extends Command {
  static override description: CommandDescription = {
    name: 'strong:sync',
    description: 'Sync Strong workout history to CSV (cursor-incremental, one row per set)',
    descriptionLong: [
      'Pulls workouts from the (unofficial) Strong backend into data/strong/workouts.csv,',
      'an append-log CSV. Normal runs resume the change-feed cursor in sync-state.json and',
      'fetch only new/edited workouts; --full (automatic on first run or a rejected cursor)',
      'walks the complete history, refusing to shrink the file if workouts vanished upstream.',
      'Connect once from Settings → Connections → Strong. Sync reuses the saved Strong session.',
    ],
    params,
  }

  async run({ args, context }: CommandArgs<Params>): Promise<CommandResult> {
    try {
      return await withStrongLock(context, () => this.sync(args, context))
    } catch (error) {
      if (error instanceof StrongSignInRequired) return CommandResult.fail(error.message)
      return CommandResult.error(error as Error, `Failed to sync Strong. ${(error as Error).message}`)
    }
  }

  private async sync(args: Params, context: CommandArgs['context']): Promise<CommandResult> {
    const { config, output } = context
    const fetchFeed = await openStrongFeed(context)
    const strongDir = path.join(<string>config.DIR_DATA, 'strong')
    const csvFile = path.join(strongDir, 'workouts.csv')
    const stateFile = path.join(strongDir, 'sync-state.json')
    const state = await readState(stateFile)

    if (!args.full && state && (await exists(csvFile))) {
      let feed: Feed | undefined
      try {
        feed = await fetchFeed(state.continuation)
      } catch (err) {
        // A rejected cursor is recoverable by walking from scratch, and the
        // backend can return HTTP 500 for a malformed cursor.
        if (!(err instanceof StrongApiError) || err.status === 429) throw err
        output.log(`\n  Change-feed fetch failed (HTTP ${err.status}) — falling back to a full sync.`)
      }
      if (feed) return this.applyIncremental(context, feed, state, csvFile, stateFile)
    }

    const feed = await fetchFeed('')
    return this.applyFull(context, feed, state, csvFile, stateFile)
  }

  /** Rebuild the CSV from a complete walk; never let it shrink silently. */
  private async applyFull(
    context: CommandArgs['context'],
    feed: Feed,
    state: SyncState | null,
    csvFile: string,
    stateFile: string,
  ): Promise<CommandResult> {
    const { output } = context
    const measurements = mergedMeasurements(state, feed)
    const sessions = feed.logs.filter(isSession).sort((a, b) => byStart({ start: a.startDate }, { start: b.startDate }))
    const rows = sessions.flatMap((log) => workoutRows(log, exerciseNamer(measurements)))

    if (await exists(csvFile)) {
      const onDisk = parseCsv(await readTextFile(csvFile)).records
      const fetchedIds = new Set(rows.map((r) => r.workoutId))
      const missing = new Map<string, string>()
      for (const row of onDisk) {
        if (row.workoutId && !fetchedIds.has(row.workoutId)) {
          missing.set(row.workoutId, `${row.start?.slice(0, 10)} ${row.workout || 'Workout'}`)
        }
      }
      if (missing.size > 0) {
        const listed = [...missing.values()].slice(0, 10).map((line) => `  ${line}`)
        return CommandResult.fail(
          `Refusing to overwrite: ${missing.size} workout(s) on disk are missing from the fetched history:\n` +
            `${listed.join('\n')}${missing.size > 10 ? `\n  … and ${missing.size - 10} more` : ''}\n` +
            'If they were deleted in Strong intentionally, move the CSV aside and rerun with --full.',
        )
      }
    }

    try {
      await outputFile(csvFile, stringifyCsv(rows, CSV_FIELDS))
      await writeState(stateFile, feed.cursor, measurements)
    } catch (err) {
      return CommandResult.error(err as Error, 'Failed to write sync results')
    }

    const latest = sessions.at(-1)
    output.log('')
    output.log(`  Full sync: ${sessions.length} workouts (${rows.length} sets).`)
    if (latest) output.log(`  Latest: ${oneLine(localized(latest.name)) || 'Workout'} — ${latest.startDate}`)
    output.log(`  → ${csvFile}\n`)
    return CommandResult.success({ mode: 'full', workouts: sessions.length, sets: rows.length, csvFile })
  }

  /** Upsert changed workouts into the existing CSV; incremental runs never remove rows. */
  private async applyIncremental(
    context: CommandArgs['context'],
    feed: Feed,
    state: SyncState,
    csvFile: string,
    stateFile: string,
  ): Promise<CommandResult> {
    const { output } = context
    const measurements = mergedMeasurements(state, feed)
    const changed = feed.logs.filter(isSession)

    if (changed.length === 0) {
      try {
        await writeState(stateFile, feed.cursor, measurements)
      } catch (err) {
        return CommandResult.error(err as Error, 'Failed to write sync state')
      }
      output.log('\n  Up to date — no workout changes since last sync.\n')
      return CommandResult.success({ mode: 'incremental', workouts: 0, sets: 0, csvFile })
    }

    const onDisk = parseCsv(await readTextFile(csvFile)).records
    const existingIds = new Set(onDisk.map((r) => r.workoutId))
    const changedIds = new Set(changed.map((l) => l.id))
    const kept = onDisk.filter((r) => !changedIds.has(r.workoutId))
    const newRows = changed
      .sort((a, b) => byStart({ start: a.startDate }, { start: b.startDate }))
      .flatMap((log) => workoutRows(log, exerciseNamer(measurements)))
    const merged = [...kept, ...newRows].sort(byStart)

    try {
      await outputFile(csvFile, stringifyCsv(merged, CSV_FIELDS))
      await writeState(stateFile, feed.cursor, measurements)
    } catch (err) {
      return CommandResult.error(err as Error, 'Failed to write sync results')
    }

    const updated = [...changedIds].filter((id) => existingIds.has(id)).length
    const added = changedIds.size - updated
    const latest = changed.at(-1)
    output.log('')
    output.log(
      `  Synced ${added} new, ${updated} updated workout(s) — ${newRows.length} sets (file now ${merged.length}).`,
    )
    if (latest) output.log(`  Latest: ${oneLine(localized(latest.name)) || 'Workout'} — ${latest.startDate}`)
    output.log(`  → ${csvFile}\n`)
    return CommandResult.success({ mode: 'incremental', workouts: changedIds.size, sets: newRows.length, csvFile })
  }
}

async function writeState(file: string, continuation: string, measurements: Record<string, string>): Promise<void> {
  const state: SyncState = { schema: 1, continuation, measurements }
  await outputFile(file, JSON.stringify(state, null, 2) + '\n')
}
