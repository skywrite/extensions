import { expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { CommandResult } from '@skywrite/commands'
import type { CommandContext } from '@skywrite/commands'
import { PlainDate, ZonedDateTime } from '@skywrite/core/dates'
import { dayDir } from '@skywrite/core/nbfs'
import { importStrongExport } from '../lib/workoutExport.ts'
import RecapStrongTask from './recap.ts'
import DataStrongSyncTask from './sync.ts'

const HEADER = 'start,end,timezone,workout,exercise,setOrder,equipment,kg,reps,seconds,distance,rpe,rest,note,workoutId'
const set = (start: string, order: number) =>
  `${start},2026-03-11T08:20:00.000Z,UTC,Morning lift,Squat,${order},Barbell,60,5,,,,,,w1`

test('strong:recap counts a workout before a late day:start for that day, never the day before', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'recap-strong-'))
  const timeDir = path.join(root, 'time')
  const dataDir = path.join(root, 'data')
  const day = new PlainDate('2026-03-11')
  const before = day.addDays(-1)
  const synced = CommandResult.success({ mode: 'incremental', workouts: 0, sets: 0, csvFile: '' })
  const sync = spyOn(DataStrongSyncTask.prototype, 'run').mockResolvedValue(synced)
  try {
    for (const [date, started] of [
      [before, '07:25'],
      [day, '09:04'],
    ] as const) {
      const dir = path.join(timeDir, dayDir(date))
      await mkdir(dir, { recursive: true })
      await writeFile(
        path.join(dir, 'day.md'),
        `---\nstarted: ${started}\ntz: UTC\n---\n\n# **${date.ymd} - ${date.dayShort}**\n`,
      )
    }
    await mkdir(path.join(dataDir, 'strong'), { recursive: true })
    // One workout at 07:34 on the day, before its 09:04 day:start.
    await writeFile(
      path.join(dataDir, 'strong', 'workouts.csv'),
      `${[HEADER, set('2026-03-11T07:34:00.000Z', 1), set('2026-03-11T07:40:00.000Z', 2)].join('\n')}\n`,
    )
    const recap = async (target: PlainDate, dryRun = true) => {
      const logs: string[] = []
      const context = {
        config: { DIR_TIME: timeDir, DIR_DATA: dataDir, DIR_STATE: path.join(root, 'state') },
        systemNow: new ZonedDateTime(`${day.ymd} 23:00`, 'UTC'),
        get notebookNow() {
          throw new Error('A scheduled recap uses its supplied day.')
        },
        output: { log: (value: string) => logs.push(value) },
      } as unknown as CommandContext
      const result = await new RecapStrongTask().run({
        args: { day: target, dryRun, noEditor: true, noAutoTag: true, noAutoRel: true },
        context,
      } as Parameters<RecapStrongTask['run']>[0])
      return { result, logs, context }
    }

    const own = await recap(day)
    const previous = await recap(before)

    expect(own.result.status).toBe('success')
    expect(own.result.data).toEqual({ workouts: 1, sets: 2 })
    expect(own.logs.join('\n')).toContain('07:34')
    expect(previous.result.data).toEqual({ outcome: 'nothing', workouts: 0, sets: 0 })
    expect(previous.logs).toContain(`No Strong activity for ${before.ymd}.`)
    expect(sync).toHaveBeenCalledTimes(2)

    const saved = await recap(day, false)
    expect(saved.result.ok).toBe(true)
    const file = saved.result.data!.file!
    expect(await readFile(file, 'utf8')).toContain('Morning lift')
    await writeFile(
      path.join(dataDir, 'strong', 'workouts.csv'),
      `${[HEADER, set('2026-03-11T07:20:00.000Z', 1)].join('\n')}\n`,
    )
    const regenerated = await recap(day, false)
    expect(regenerated.result.data?.file).toBe(file)
    expect(await readFile(file, 'utf8')).toContain('07:20')

    sync.mockResolvedValue(CommandResult.fail('Strong needs you to sign in. Run sky strong:auth.'))
    const unconfirmed = await recap(before)
    expect(unconfirmed.result.status).toBe('fail')
    expect(unconfirmed.result.message).toContain('sky strong:auth')
    expect(unconfirmed.logs).not.toContain(`No Strong activity for ${before.ymd}.`)
    const cached = await recap(day)
    expect(cached.result.data).toEqual({ workouts: 1, sets: 1 })
    expect(cached.logs.join('\n')).toContain('Using the last synced Strong workouts.')

    await importStrongExport(
      own.context,
      'Date;Workout Name;Exercise Name;Set Order;Weight (kg);Reps\n2026-03-11 07:25:00;Atlas import;Squat;1;60;5\n',
    )
    const imported = await recap(day)
    expect(imported.result.data).toEqual({ workouts: 1, sets: 1 })
    expect(imported.logs.join('\n')).toContain('Atlas import')
    expect(imported.logs.join('\n')).toContain('Using the Strong CSV')
  } finally {
    sync.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})
