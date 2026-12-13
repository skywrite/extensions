import * as path from 'node:path'
import type { CommandContext } from '@skywrite/commands'
import { Instant, ZonedDateTime } from '@skywrite/core/dates'
import { readTextFile, writeJson } from '@skywrite/core/fs'
import { parseInstant } from '@skywrite/core/recap'
import { parse } from 'csv-parse/sync'
import { KG_PER_LB, type SetRow } from './renderRecap.ts'
import { withStrongLock } from './session.ts'

export type WeightUnit = 'kg' | 'lb'
export type StrongExportSummary = { workouts: number; sets: number; importedOn: string }
export type StrongWorkoutExport = StrongExportSummary & { schema: 1; rows: SetRow[] }

export class StrongExportError extends Error {}

export class StrongExportWeightUnitRequired extends StrongExportError {
  constructor() {
    super('Choose the weight unit used in this export.')
  }
}

function workoutExportFile(context: CommandContext): string {
  return path.join(context.config.DIR_DATA as string, 'strong', 'imported-workouts.json')
}

export async function readStrongExport(context: CommandContext): Promise<StrongWorkoutExport | null> {
  try {
    const snapshot = JSON.parse(await readTextFile(workoutExportFile(context))) as StrongWorkoutExport
    if (snapshot?.schema === 1 && Array.isArray(snapshot.rows) && snapshot.rows.length) return snapshot
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
  }
  throw new StrongExportError('Sky could not read the saved workout export. Import the CSV again.')
}

export function exportSummary({ workouts, sets, importedOn }: StrongWorkoutExport): StrongExportSummary {
  return { workouts, sets, importedOn }
}

export async function importStrongExport(
  context: CommandContext,
  text: string,
  weightUnit?: WeightUnit,
): Promise<StrongExportSummary> {
  const rows = parseStrongExport(text, context.systemNow.timezone, weightUnit)
  const snapshot: StrongWorkoutExport = {
    schema: 1,
    rows,
    sets: rows.length,
    workouts: new Set(rows.map((row) => row.workoutId)).size,
    importedOn: context.systemNow.plainDateTime.plainDate.ymd,
  }
  await withStrongLock(context, () => writeJson(workoutExportFile(context), snapshot))
  return exportSummary(snapshot)
}

const oneLine = (value: string | undefined): string => (value ?? '').trim().replace(/\s*\r?\n\s*/g, ' / ')
const number = (value: string | undefined): number => (value?.trim() ? Number(value.replace(',', '.')) : NaN)

function toWeightUnit(value: string | undefined): WeightUnit | undefined {
  switch (value?.trim().toLowerCase()) {
    case 'kg':
    case 'kilograms':
    case 'kgs':
      return 'kg'
    case 'lb':
    case 'pounds':
    case 'lbs':
      return 'lb'
  }
}

function workoutStart(value: string, timezone: string): Instant | null {
  const timestamp = value.trim()
  const exact = parseInstant(timestamp.replace(' ', 'T'))
  if (exact) return exact
  if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(timestamp)) return null
  try {
    return Instant.fromEpochMilliseconds(new ZonedDateTime(timestamp.replace('T', ' '), timezone).epochMilliseconds)
  } catch {
    return null
  }
}

function workoutSeconds(value: string | undefined): number {
  if (!value?.trim()) return 0
  const numeric = number(value)
  if (Number.isFinite(numeric)) return Math.max(0, Math.round(numeric))
  const parts = /^(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?$/.exec(value.trim())
  return parts ? Number(parts[1] ?? 0) * 3600 + Number(parts[2] ?? 0) * 60 + Number(parts[3] ?? 0) : 0
}

function distanceMeters(row: Record<string, string>): string {
  const meters = number(row['distance (meters)'])
  if (Number.isFinite(meters)) return String(meters)
  const distance = number(row.distance)
  if (!Number.isFinite(distance)) return ''
  const unit = row['distance unit']?.trim().toLowerCase()
  if (unit === 'm' || unit === 'meters') return String(distance)
  if (unit === 'km' || unit === 'kilometers') return String(distance * 1000)
  if (unit === 'mi' || unit === 'miles') return String(distance * 1609.344)
  return ''
}

/** Strong's current export labels kilograms. Older exports can require a unit choice. */
export function parseStrongExport(text: string, timezone: string, weightUnit?: WeightUnit): SetRow[] {
  let weightColumn = ''
  let unitsFromHeader: WeightUnit | undefined
  let source: Record<string, string>[]
  try {
    source = parse(text, {
      bom: true,
      delimiter: text.trimStart().split(/\r?\n/, 1)[0].includes(';') ? ';' : ',',
      skip_empty_lines: true,
      columns: (rawHeaders: string[]) => {
        const headers = rawHeaders.map((name) => name.trim().toLowerCase())
        if (!['date', 'workout name', 'exercise name', 'set order'].every((name) => headers.includes(name))) {
          throw new StrongExportError('Choose the workout CSV exported from Strong’s Settings.')
        }
        weightColumn = headers.find((name) => /^weight(?: \((?:kg|kgs|lb|lbs)\))?$/.test(name)) ?? ''
        unitsFromHeader = toWeightUnit(/\((.+)\)/.exec(weightColumn)?.[1])
        return headers
      },
    })
  } catch (error) {
    if (error instanceof StrongExportError) throw error
    const line = (error as { lines?: number }).lines
    throw new StrongExportError(
      `Sky could not read the Strong CSV${line ? ` at line ${line}` : ''}. Export the workouts again.`,
    )
  }

  const rows: Array<{ row: SetRow; start: Instant }> = []
  for (const [index, sourceRow] of source.entries()) {
    if (sourceRow['set order'].trim().toLowerCase() === 'rest timer') continue
    const exercise = oneLine(sourceRow['exercise name'])
    if (!exercise) continue
    const start = workoutStart(sourceRow.date, sourceRow['time zone'] || sourceRow.timezone || timezone)
    if (!start) throw new StrongExportError(`Sky could not read the workout date in Strong CSV row ${index + 2}.`)

    const weight = number(sourceRow[weightColumn])
    const unit = unitsFromHeader ?? toWeightUnit(sourceRow['weight unit']) ?? weightUnit
    if (Number.isFinite(weight) && weight !== 0 && !unit) throw new StrongExportWeightUnitRequired()
    const duration = workoutSeconds(sourceRow['duration (sec)'] || sourceRow['workout duration'] || sourceRow.duration)
    const workout = oneLine(sourceRow['workout name'])
    const seconds = number(sourceRow.seconds)
    const reps = number(sourceRow.reps)
    rows.push({
      start,
      row: {
        start: start.toString(),
        end: start.add({ seconds: duration }).toString(),
        workout,
        workoutId: JSON.stringify([start.toString(), sourceRow['workout #'] || workout]),
        exercise,
        equipment: /\bdumbbell\b/i.test(exercise) ? 'dumbbell' : '',
        kg: Number.isFinite(weight) ? String(unit === 'lb' ? weight * KG_PER_LB : weight) : '',
        reps: Number.isFinite(reps) ? String(reps) : '',
        seconds: Number.isFinite(seconds) && seconds > 0 ? String(Math.round(seconds)) : '',
        distance: distanceMeters(sourceRow),
        note: oneLine(sourceRow.notes),
      },
    })
  }

  if (!rows.length) throw new StrongExportError('This Strong export contains no workout sets.')
  return rows.sort((left, right) => Instant.compare(left.start, right.start)).map(({ row }) => row)
}
