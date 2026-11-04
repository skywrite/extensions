/**
 * Reading a meeting file for HubSpot: who was there, which orgs it is
 * filed under, when it happened, and the text worth sending. The activity
 * id Sky sent is recorded under hubspot: in the file, so a second run
 * rewrites that activity instead of adding another.
 */

import * as path from 'node:path'
import type { CommandContext } from '@skywrite/commands'
import { exists, readTextFile } from '@skywrite/core/fs'
import { MeetingDocument } from '@skywrite/core/models'
import { HANDLE } from './mapping.ts'
import type { UploadChoice } from './settings.ts'

export type MeetingLink = { meeting?: string; deal?: string; updated?: string }

export function meetingLink(doc: MeetingDocument): MeetingLink {
  const raw = doc.yaml[HANDLE]
  return (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as MeetingLink
}

export function setMeetingLink(doc: MeetingDocument, link: MeetingLink): void {
  doc.yaml[HANDLE] = { ...meetingLink(doc), ...link }
}

const strip = (name: string) => name.replace(/^\[\[|\]\]$/g, '').replace(/\|.*$/, '').trim()

/** The names in `who:` — a string, a list, or one string joined by commas or "and". */
export function attendeeNames(doc: MeetingDocument): string[] {
  const raw = doc.yaml['who']
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/\s*[,;]\s*|\s+and\s+|\s*&\s*/) : []
  return [...new Set(list.map((n) => strip(String(n))).filter(Boolean))]
}

/** The names in `rel:` — the people, orgs and projects the meeting is filed under. File entries are not names. */
export function relNames(doc: MeetingDocument): string[] {
  const raw = doc.yaml['rel']
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/\s*;\s*/) : []
  return [...new Set(list.filter((n): n is string => typeof n === 'string').map(strip).filter(Boolean))]
}

export async function readMeetingFile(context: CommandContext, query: string): Promise<{ path: string; doc: MeetingDocument } | null> {
  const base = context.config.DIR_BASE as string
  for (const candidate of [query, path.join(base, query)]) {
    if (candidate.endsWith('.md') && (await exists(candidate))) {
      const file = path.resolve(candidate)
      return { path: file, doc: MeetingDocument.fromMarkdown(await readTextFile(file)) }
    }
  }
  return null
}

/** The day a file sits under: the `MM-DD` folder of a `time/YYYY/…` path. */
export function dayOf(file: string): string | null {
  const parts = file.replace(/\\/g, '/').split('/')
  const year = parts.find((p) => /^\d{4}$/.test(p))
  const day = [...parts].reverse().find((p) => /^\d{2}-\d{2}$/.test(p))
  return year && day ? `${year}-${day}` : null
}

/**
 * When the meeting started and ended, as ISO instants, from the day the
 * file sits under and the times in `when:`. A meeting whose time cannot be
 * read lands at noon that day.
 */
export function meetingInstants(file: string, doc: MeetingDocument, timezone: string): { startedAt: string; endedAt?: string } | null {
  const ymd = dayOf(file)
  if (!ymd) return null
  const when = String(doc.yaml['when'] ?? '')
  const times = [...when.matchAll(/(\d{1,2}):(\d{2})/g)].map((m) => `${m[1].padStart(2, '0')}:${m[2]}`)
  const startedAt = instantOf(ymd, times[0] ?? '12:00', timezone)
  const minutes = durationMinutes(when)
  const endedAt = times[1]
    ? instantOf(ymd, times[1], timezone)
    : minutes
      ? new Date(new Date(startedAt).getTime() + minutes * 60_000).toISOString()
      : undefined
  return { startedAt, ...(endedAt ? { endedAt } : {}) }
}

/** A length written after the time: `25m`, `1h`, `1h30m`, `90 min`. */
export function durationMinutes(when: string): number | null {
  const match = /(?:^|\s)(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?:in)?)?\s*$/i.exec(when.replace(/\d{1,2}:\d{2}/g, ' ').trim())
  if (!match || (!match[1] && !match[2])) return null
  return Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0)
}

/** A wall-clock time in a zone as an ISO instant: read the zone's offset at that moment, twice to settle a DST edge. */
export function instantOf(ymd: string, hm: string, timezone: string): string {
  const [h, m] = hm.split(':').map(Number)
  const wall = Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10)), h, m)
  const offsetAt = (at: number) => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).formatToParts(new Date(at))
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0)
    return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute')) - at
  }
  let at = wall - offsetAt(wall)
  at = wall - offsetAt(at)
  return new Date(at).toISOString()
}

/**
 * The sections a summary sends, matched at the start of a heading so
 * `Action Items (me)` and `Action Items (others)` both count. Questions and
 * loose ends are the writer's own thinking and stay in the notebook.
 */
const SUMMARY_SECTIONS = ['summary', 'meeting summary', 'decisions', 'action items', 'next steps']

/** The text to send: the whole body, or only its summary-shaped sections. */
export function updateText(doc: MeetingDocument, choice: UploadChoice): string {
  const body = doc
    .toMarkdown({ yaml: false })
    .replace(/^#\s+.*$/m, '')
    .trim()
  if (choice === 'Full notes') return body
  const kept: string[] = []
  let keep = false
  for (const line of body.split('\n')) {
    const heading = /^##\s+(.+?)\s*$/.exec(line)
    if (heading) {
      const name = heading[1].toLowerCase().replace(/\s+/g, ' ').trim()
      keep = SUMMARY_SECTIONS.some((section) => name === section || name.startsWith(`${section} `))
      if (keep) kept.push(line)
      continue
    }
    if (keep) kept.push(line)
  }
  const text = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  return text || body
}

/** The activity's title: the meeting's own summary line, else who it was with. */
export function updateTitle(doc: MeetingDocument): string {
  const summary = doc.summary?.trim()
  if (summary) return summary
  const who = attendeeNames(doc)
  return who.length ? `Meeting with ${who.join(', ')}` : 'Meeting'
}
