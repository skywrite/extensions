import { Instant, type PlainDate } from '@skywrite/core/dates'
import { dayClock, dayLabel, parseInstant } from '@skywrite/core/recap'

/** One parsed row of data/strong/workouts.csv (one completed set). */
export type SetRow = Record<string, string>

type Exercise = { name: string; sets: SetRow[]; notes: string[] }
type Workout = { id: string; name: string; start: string; end: string; exercises: Exercise[] }

/** Rows are chronological with a workout's sets contiguous — group by workout, then exercise, in performed order. */
export function groupWorkouts(rows: SetRow[]): Workout[] {
  const workouts: Workout[] = []
  for (const row of rows) {
    let workout = workouts.at(-1)
    if (!workout || workout.id !== row.workoutId) {
      workout = { id: row.workoutId, name: row.workout, start: row.start, end: row.end, exercises: [] }
      workouts.push(workout)
    }
    let exercise = workout.exercises.at(-1)
    if (!exercise || exercise.name !== row.exercise) {
      exercise = { name: row.exercise, sets: [], notes: [] }
      workout.exercises.push(exercise)
    }
    exercise.sets.push(row)
    if (row.note && !exercise.notes.includes(row.note)) exercise.notes.push(row.note)
  }
  return workouts
}

// Strong stores weights as kg at float precision, but the plates are pounds
// (43.09127515 kg is exactly 95 lb) — render lb, rounded to the half.
export const KG_PER_LB = 0.45359237

function lbLabel(kg: string): string {
  const lb = Math.round((parseFloat(kg) / KG_PER_LB) * 2) / 2
  return `${lb}lb`
}

/** "90" → "90s", "1500" → "25m" — gym-scale durations. */
function durationLabel(seconds: string): string {
  const s = parseInt(seconds, 10)
  if (s < 180) return `${s}s`
  return s % 60 === 0 ? `${s / 60}m` : `${Math.floor(s / 60)}m${s % 60}s`
}

// Consecutive equal sets render as one run, always sets×reps first:
// "2×10 @ 105lb" (weighted), "3×12" (bodyweight), "1× 25m" (timed).
function formatRun(count: number, set: SetRow): string {
  if (set.reps && set.kg && parseFloat(set.kg) > 0) return `${count}×${set.reps} @ ${lbLabel(set.kg)}`
  if (set.reps) return `${count}×${set.reps}`
  if (set.seconds) return `${count}× ${durationLabel(set.seconds)}`
  if (set.distance) return `${count}× ${set.distance}m`
  return `${count}×`
}

function exerciseLine(exercise: Exercise): string {
  const runs: string[] = []
  let runStart = 0
  const key = (s: SetRow) => `${s.kg}|${s.reps}|${s.seconds}|${s.distance}`
  for (let i = 1; i <= exercise.sets.length; i++) {
    if (i === exercise.sets.length || key(exercise.sets[i]) !== key(exercise.sets[runStart])) {
      runs.push(formatRun(i - runStart, exercise.sets[runStart]))
      runStart = i
    }
  }
  // The programmed rest, when it's uniform across the exercise's sets.
  const rests = [...new Set(exercise.sets.map((s) => s.rest).filter(Boolean))]
  const rest = rests.length === 1 ? ` · rest ${durationLabel(rests[0])}` : ''
  return `- ${exercise.name}: ${runs.join(' · ')}${rest}`
}

/**
 * Σ weight×reps over weighted sets, in lb — a witnessed total, unlike an
 * hours figure. A dumbbell weight is one hand's, so it counts twice —
 * matching how the Strong app tallies volume.
 */
function volumeLb(rows: SetRow[]): number {
  let total = 0
  for (const row of rows) {
    const kg = parseFloat(row.kg)
    const reps = parseFloat(row.reps)
    if (!Number.isFinite(kg) || !Number.isFinite(reps)) continue
    total += (kg / KG_PER_LB) * reps * (row.equipment === 'dumbbell' ? 2 : 1)
  }
  return Math.round(total)
}

export function renderStrongRecap(
  rows: SetRow[],
  day: PlainDate,
  timezone: string,
): { body: string; firstClock: string; lastClock: string } {
  const workouts = groupWorkouts(rows)

  const clocks = workouts.map((w) => {
    const startInstant = Instant.from(w.start)
    const start = dayClock(startInstant, day, timezone)
    const end = dayClock(parseInstant(w.end) ?? startInstant, day, timezone)
    return { start, end }
  })

  const exerciseCount = workouts.reduce((n, w) => n + w.exercises.length, 0)
  const volume = volumeLb(rows)
  const stats = [
    `${workouts.length} workout${workouts.length === 1 ? '' : 's'}`,
    `${exerciseCount} exercise${exerciseCount === 1 ? '' : 's'}`,
    `${rows.length} set${rows.length === 1 ? '' : 's'}`,
    ...(volume > 0 ? [`${volume.toLocaleString('en-US')} lb lifted`] : []),
  ]

  const lines: string[] = [`# Lifting — ${dayLabel(day)}`, '', stats.join(' · ')]
  workouts.forEach((workout, i) => {
    lines.push('', `## ${workout.name || 'Workout'} · ${clocks[i].start} – ${clocks[i].end}`, '')
    for (const exercise of workout.exercises) {
      lines.push(exerciseLine(exercise))
      for (const note of exercise.notes) lines.push(`  - ${note}`)
    }
  })

  return { body: lines.join('\n') + '\n', firstClock: clocks[0].start, lastClock: clocks.at(-1)!.end }
}
