import * as path from 'node:path'
import { Command, CommandResult, dayYesterdayArg, Flag, isSuccess } from '@skywrite/commands'
import type { CommandArgs, CommandDescription, InferParams } from '@skywrite/commands'
import { parseCsv } from '@skywrite/core/csv'
import { Instant, PlainDate } from '@skywrite/core/dates'
import {
  createMarkdownContent,
  MarkdownSaveConflictError,
  readMarkdownContent,
  saveMarkdownContent,
} from '@skywrite/core/documents'
import { exists, readTextFile, withProcessLock } from '@skywrite/core/fs'
import { RecapDocument } from '@skywrite/core/models'
import { dayActionDir } from '@skywrite/core/nbfs'
import {
  clockPrefix,
  dayWindow,
  enrichRecap,
  findRecapFile,
  findWakeCutoff,
  findWakeStart,
  parseInstant,
  readRecapCuration,
} from '@skywrite/core/recap'
import { openEditor } from '@skywrite/core/shell'
import { renderStrongRecap, type SetRow } from '../lib/renderRecap.ts'
import { readStrongExport } from '../lib/workoutExport.ts'
import DataStrongSyncTask from './sync.ts'

const APP = 'strong'
const WHAT = 'Lifting - Strong'
// The standing tag: the floor when the file carries none and the classifier abstains.
const TAGS = 'Health/Exercise/Lifting'
// What the tag and rel classifiers are told they are labeling.
const KIND = 'daily Strong lifting recap'
// Scan this far before day:start for the wake that really opens the day (mirrors recap:github).
const WAKE_LOOKBACK_MS = 12 * 3_600_000

const params = {
  day: dayYesterdayArg(),
  dryRun: Flag.bool('Render the recap without writing it', { default: false }),
  noEditor: Flag.bool('Skip opening the recap in the editor', { default: false }),
  rel: Flag.string('Related entities, comma-separated', { optional: true }),
  noAutoTag: Flag.bool('Skip automatic tagging from the archived-recaps tag corpus', { default: false }),
  noAutoRel: Flag.bool('Skip automatic rel suggestion from the entity graph', { default: false }),
}

type Params = InferParams<typeof params>
/** `outcome: 'nothing'` tells the automation ledger a quiet day from a day of work. */
type Result = { outcome?: 'nothing'; file?: string; workouts: number; sets: number }

function rowsForDay(
  records: readonly SetRow[],
  day: PlainDate,
  window: Awaited<ReturnType<typeof dayWindow>>,
): SetRow[] {
  // Wake-to-wake attribution includes a lift before a late day:start and excludes the next morning.
  const lookback = window.start.epochMilliseconds - WAKE_LOOKBACK_MS
  const candidates = records.flatMap((row) => {
    const instant = parseInstant(row.start)
    return instant && instant.epochMilliseconds >= lookback && Instant.compare(instant, window.end) < 0
      ? [{ row, instant }]
      : []
  })
  const instants = [...new Set(candidates.map(({ instant }) => instant.epochMilliseconds))]
    .sort((a, b) => a - b)
    .map((t) => Instant.fromEpochMilliseconds(t))
  const start = findWakeStart(instants, day, window.timezone, window.start) ?? window.start
  const cutoff = findWakeCutoff(
    instants.filter((instant) => Instant.compare(instant, start) >= 0),
    day,
    window.timezone,
    start,
  )
  return candidates
    .filter(({ instant }) => Instant.compare(instant, start) >= 0 && (!cutoff || Instant.compare(instant, cutoff) <= 0))
    .map(({ row }) => row)
}

export default class RecapStrongTask extends Command {
  static override description: CommandDescription = {
    name: 'strong:recap',
    description: "Recap the day's Strong workouts into actions/recaps/",
    descriptionLong: [
      'Uses the latest available Strong sync or imported CSV, then digests',
      "the day's workouts into one recap doc: exercises with set runs, span, and",
      'volume. The day defaults to yesterday so a bare run always covers a',
      'completed day. The day runs wake to wake: a workout before a late',
      "day:start, on the day's own morning, counts for that day. Re-running",
      'replaces the recap.',
    ],
    usage: [
      'sky strong:recap              # Recap yesterday',
      'sky strong:recap 2026-02-06   # Recap a specific day',
      'sky strong:recap --dry-run    # Render without writing',
      'sky strong:recap --no-editor  # Write without opening the recap',
    ],
    params,
  }

  async run(command: CommandArgs<Params>): Promise<CommandResult<Result>> {
    const { args, context } = command
    const lock = path.join(context.config.DIR_STATE as string, 'strong', 'recaps', `${args.day.ymd}.lock`)
    try {
      return await withProcessLock(lock, () => this.recap(command))
    } catch (error) {
      if (error instanceof MarkdownSaveConflictError) {
        return CommandResult.fail(
          `The Strong recap for ${args.day.ymd} changed while Sky was preparing it. Run the recap again.`,
        )
      }
      return CommandResult.error(
        error as Error,
        `Could not recap Strong for ${args.day.ymd}. ${(error as Error).message}`,
      )
    }
  }

  private async recap({ args, context, tasks, rawArgs }: CommandArgs<Params>): Promise<CommandResult<Result>> {
    const { config, output } = context
    const timeDir = <string>config.DIR_TIME

    const { day } = args
    const today = context.systemNow.plainDateTime.plainDate
    if (PlainDate.compare(day, today) > 0) {
      return CommandResult.fail(`${day.ymd} is in the future — nothing to recap.`)
    }

    // Refresh the API cache when a saved session is available. An export is an independent snapshot.
    const pull = await new DataStrongSyncTask().run({ args: { full: false }, context, tasks, rawArgs })
    const csvFile = path.join(<string>config.DIR_DATA, 'strong', 'workouts.csv')
    const syncProblem = isSuccess(pull) ? null : (pull.message ?? 'Strong sync failed.')
    const imported = syncProblem ? await readStrongExport(context) : null
    const hasCache = await exists(csvFile)
    if (!imported && !hasCache) {
      return CommandResult.fail(
        `No Strong workouts are available. ${syncProblem ?? 'Import a workout CSV in Strong settings.'}`,
      )
    }

    const window = await dayWindow(day, timeDir)
    const exportStart = parseInstant(imported?.rows[0]?.start)
    const exportEnd = parseInstant(imported?.rows.at(-1)?.start)
    const exportCoversDay = Boolean(
      exportStart &&
      exportEnd &&
      Instant.compare(exportStart, window.start) <= 0 &&
      Instant.compare(exportEnd, window.end) >= 0,
    )
    const importedRows = imported ? rowsForDay(imported.rows, day, window) : []
    const useExport = imported && (importedRows.length > 0 || exportCoversDay)
    const rows =
      useExport || !hasCache ? importedRows : rowsForDay(parseCsv(await readTextFile(csvFile)).records, day, window)
    if (useExport) output.log(`Using the Strong CSV imported on ${imported.importedOn}.`)
    else if (syncProblem && hasCache) output.log(`  ⚠ Using the last synced Strong workouts. ${syncProblem}`)

    if (rows.length === 0) {
      if (syncProblem && !exportCoversDay) {
        const next = imported ? 'Import a newer Strong workout CSV to update the recap.' : syncProblem
        return CommandResult.fail(`Could not confirm Strong activity for ${day.ymd}. ${next}`)
      }
      output.log(`No Strong activity for ${day.ymd}.`)
      return CommandResult.success({ outcome: 'nothing', workouts: 0, sets: 0 })
    }

    const rendered = renderStrongRecap(rows, day, window.timezone)
    const when =
      rendered.firstClock === rendered.lastClock
        ? `${day.ymd} ${rendered.firstClock}`
        : `${day.ymd} ${rendered.firstClock} - ${rendered.lastClock}`

    const relList = args.rel
      ?.split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)

    // Re-runs keep the file's hand-curated tags and rel; the classifiers fill
    // only what is still empty, and the standing tag is the floor.
    const existing = await findRecapFile(day, APP, timeDir)
    const snapshot = existing ? await readMarkdownContent(existing) : null
    const curation = await readRecapCuration(day, APP, timeDir)
    const curated = await enrichRecap(
      { app: APP, what: WHAT, body: rendered.body, kind: KIND },
      { rel: relList?.length ? relList : curation.rel, tags: curation.tags },
      { noAutoTag: args.noAutoTag, noAutoRel: args.noAutoRel, log: (line) => output.log(line) },
    )

    const doc = RecapDocument.create({
      app: APP,
      what: WHAT,
      when,
      tags: curated.tags ?? TAGS,
      rel: curated.rel,
      body: rendered.body,
    })
    const contents = doc.toMarkdown()
    const workouts = new Set(rows.map((row) => row.workoutId)).size

    if (args.dryRun) {
      output.log(contents)
      return CommandResult.success({ workouts, sets: rows.length })
    }

    // A Strong recap has one identity per day. Keep the existing path if an earlier workout turns up.
    const file =
      existing ?? path.join(timeDir, dayActionDir('recap', day), `${clockPrefix(rendered.firstClock)}_${APP}.md`)
    if (snapshot) await saveMarkdownContent(file, contents, snapshot.version)
    else await createMarkdownContent(file, contents)
    output.log(`Recapped ${workouts} workout${workouts === 1 ? '' : 's'} (${rows.length} sets) → ${file}`)

    // The recap is meant to be looked at — pop it into the editor.
    if (!args.noEditor) await openEditor([{ file }])

    return CommandResult.success({ file, workouts, sets: rows.length })
  }
}
