import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import type { CommandContext } from '@skywrite/commands'
import { ZonedDateTime } from '@skywrite/core/dates'
import { parseStrongExport, readStrongExport } from '../lib/workoutExport.ts'
import StrongImportTask from './import.ts'

test('imports Strong’s semicolon export with kilogram weights and quoted workout notes', () => {
  const text =
    '\uFEFF' +
    [
      '"Workout #";"Date";"Workout Name";"Duration (sec)";"Exercise Name";"Set Order";"Weight (kg)";"Reps";"Seconds";"Notes"',
      '"1";"2026-03-11 07:05:00";"Atlas";"1800";"Bench Press (Dumbbell)";"Rest Timer";"";"";"90";""',
      '"1";"2026-03-11 07:05:00";"Atlas";"1800";"Bench Press (Dumbbell)";"1";"27,5";"8";"";"A note; with ""quotes""\nand a new line"',
    ].join('\r\n')
  const rows = parseStrongExport(text, 'America/Chicago')
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({
    start: '2026-03-11T12:05:00Z',
    end: '2026-03-11T12:35:00Z',
    workout: 'Atlas',
    exercise: 'Bench Press (Dumbbell)',
    equipment: 'dumbbell',
    kg: '27.5',
    reps: '8',
    note: 'A note; with "quotes" / and a new line',
  })
})

test('a legacy export asks for its weight unit and keeps the live workout cache', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'strong-export-test-'))
  const data = path.join(root, 'data')
  const dir = path.join(data, 'strong')
  const cache = path.join(dir, 'workouts.csv')
  const csv = [
    'Date,Workout Name,Duration,Exercise Name,Set Order,Weight,Reps',
    '2026-03-11 07:05:00,Atlas,30m,Squat,1,100,5',
  ].join('\n')
  const context = {
    config: { DIR_STATE: path.join(root, 'state'), DIR_DATA: data },
    env: {},
    output: { log: () => {} },
    systemNow: new ZonedDateTime('2026-03-12 09:00', 'UTC'),
  } as unknown as CommandContext
  const importCsv = (args: { csv: string; weightUnit?: 'lb' | 'kg' }) =>
    new StrongImportTask().run({ args, context } as Parameters<StrongImportTask['run']>[0])
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(cache, 'fixture live cache')
    expect((await importCsv({ csv })).data).toEqual({ needsWeightUnit: true })
    expect(await readStrongExport(context)).toBeNull()
    const result = await importCsv({ csv, weightUnit: 'lb' })
    expect(result.data).toEqual({ workouts: 1, sets: 1, importedOn: '2026-03-12' })
    const snapshot = await readStrongExport(context)
    expect(Number(snapshot?.rows[0].kg)).toBeCloseTo(45.359237)
    expect(snapshot?.rows[0].end).toBe('2026-03-11T07:35:00Z')
    expect((await importCsv({ csv: 'a,b\n1,2' })).status).toBe('fail')
    expect(await readStrongExport(context)).toEqual(snapshot)
    expect(await readFile(cache, 'utf8')).toBe('fixture live cache')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
