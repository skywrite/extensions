/**
 * Finding and writing the notebook files the extension touches: a person
 * under people/, an organization under orgs/, a meeting under a day.
 *
 * Lookup by name goes through the service's people index, the same surface
 * Sky's own name resolution uses. Lookup by email or domain reads the
 * files, once per run. Never by guess: more than one match is returned as
 * such, for the command to list.
 *
 * Writes go through the service's document save, which carries a version:
 * a file edited in the browser at the same moment comes back as a
 * conflict, never a silent overwrite. The mutation is applied to the
 * service's copy of the file, so what was read from disk only shapes the
 * command's report.
 */

import * as path from 'node:path'
import type { CommandContext } from '@skywrite/commands'
import { fetchPeopleIndex, serviceDocumentIO, toNotebookRelative } from '@skywrite/core/documents'
import { exists, readTextFile, walk } from '@skywrite/core/fs'
import { OrganizationDocument, PersonDocument } from '@skywrite/core/models'
import { latinize } from '@skywrite/core/string'

export type Found<T> = { path: string; doc: T }

/** Lowercase, unaccented, alphanumerics only — the same name reads the same. */
export function normalizeName(name: string): string {
  return latinize(name).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

export function hostOf(url: string | undefined): string | null {
  if (!url) return null
  try {
    return new URL(url.includes('://') ? url : `https://${url}`).hostname.replace(/^www\./, '').toLowerCase()
  } catch {
    return null
  }
}

export function todayOf(context: CommandContext): string {
  return context.systemNow.plainDateTime.plainDate.ymd
}

function firstEmail(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0]
  return value || undefined
}

/** The address a person file carries: business first, then personal. */
export function emailOfPerson(doc: PersonDocument): string | undefined {
  return firstEmail(doc.email.business) ?? firstEmail(doc.email.personal)
}

// ── reading a folder once per run ───────────────────────────────────

const WALK_TTL_MS = 10_000
const walked = new Map<string, { at: number; files: string[] }>()

/** Every markdown file under a folder, remembered for a few seconds so one run walks it once. */
async function markdownFiles(dir: string): Promise<string[]> {
  const cached = walked.get(dir)
  if (cached && Date.now() - cached.at < WALK_TTL_MS) return cached.files
  const files: string[] = []
  if (await exists(dir)) {
    for await (const entry of walk(dir)) {
      if (entry.isFile && entry.path.endsWith('.md')) files.push(entry.path)
    }
  }
  walked.set(dir, { at: Date.now(), files })
  return files
}

/** A query that is a file: absolute, notebook-relative, or relative to the collection's folder. */
async function fileFor(query: string, dir: string, base: string): Promise<string | null> {
  if (!query.endsWith('.md') && !query.includes('/')) return null
  for (const candidate of [query, path.join(base, query), path.join(dir, query)]) {
    if (await exists(candidate)) return path.resolve(candidate)
  }
  return null
}

async function readPerson(file: string): Promise<Found<PersonDocument>> {
  return { path: file, doc: PersonDocument.fromMarkdown(await readTextFile(file)) }
}

export async function findPeople(context: CommandContext, query: string): Promise<Found<PersonDocument>[]> {
  const base = context.config.DIR_BASE as string
  const dir = context.config.DIR_PEOPLE as string
  const direct = await fileFor(query, dir, base)
  if (direct) return [await readPerson(direct)]

  const wantedEmail = query.includes('@') ? query.trim().toLowerCase() : null
  if (wantedEmail) {
    const found: Found<PersonDocument>[] = []
    for (const file of await markdownFiles(dir)) {
      const doc = PersonDocument.fromMarkdown(await readTextFile(file))
      const emails = [doc.email.business, doc.email.personal].flat().filter((e): e is string => typeof e === 'string')
      if (emails.some((e) => e.toLowerCase() === wantedEmail)) found.push({ path: file, doc })
    }
    return found
  }

  const wanted = normalizeName(query)
  const entries = (await fetchPeopleIndex()).filter((entry) => entry.names.some((n) => normalizeName(n) === wanted))
  return Promise.all(entries.map((entry) => readPerson(path.join(base, entry.path))))
}

export async function findOrgs(context: CommandContext, query: string): Promise<Found<OrganizationDocument>[]> {
  const dir = context.config.DIR_ORGS as string
  const direct = await fileFor(query, dir, context.config.DIR_BASE as string)
  if (direct) return [{ path: direct, doc: OrganizationDocument.fromMarkdown(await readTextFile(direct)) }]

  const wanted = normalizeName(query)
  const wantedHost = /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(query.trim()) ? query.trim().toLowerCase() : null
  const found: Found<OrganizationDocument>[] = []
  for (const file of await markdownFiles(dir)) {
    const doc = OrganizationDocument.fromMarkdown(await readTextFile(file))
    const byHost = wantedHost !== null && hostOf(doc.site) === wantedHost
    const byName =
      wantedHost === null &&
      (normalizeName(doc.name ?? '') === wanted || (typeof doc.slug === 'string' && normalizeName(doc.slug) === wanted))
    if (byHost || byName) found.push({ path: file, doc })
  }
  return found
}

/** Every person and org file, for a pass over all of them. */
export async function allProfiles(
  context: CommandContext,
): Promise<Array<{ type: 'person' | 'org'; path: string; doc: PersonDocument | OrganizationDocument }>> {
  const people = await markdownFiles(context.config.DIR_PEOPLE as string)
  const orgs = await markdownFiles(context.config.DIR_ORGS as string)
  return [
    ...(await Promise.all(people.map(async (file) => ({ type: 'person' as const, path: file, doc: PersonDocument.fromMarkdown(await readTextFile(file)) })))),
    ...(await Promise.all(orgs.map(async (file) => ({ type: 'org' as const, path: file, doc: OrganizationDocument.fromMarkdown(await readTextFile(file)) })))),
  ]
}

// ── writing through the service ──────────────────────────────────────

type Parsed = { yaml: Record<string, unknown>; toMarkdown(): string }

/**
 * Apply a change to a file and save it with the service's version check.
 * The change is applied to the service's current copy, and once more to a
 * newer copy if one landed meanwhile, so it must leave the same result
 * whenever it runs on the same file. Answers whether anything changed.
 */
export async function saveDocument<T extends Parsed>(
  context: CommandContext,
  file: string,
  parse: (text: string) => T,
  change: (doc: T) => void,
  today: string,
): Promise<'saved' | 'unchanged'> {
  const rel = toNotebookRelative(path.resolve(file), context.config.DIR_BASE as string)
  const io = serviceDocumentIO()
  let snapshot = await io.read(rel)
  if (!snapshot) throw new Error(`The service has no document at ${rel}.`)
  for (let attempt = 0; attempt < 2; attempt++) {
    const doc = parse(snapshot.content)
    change(doc)
    doc.yaml['updated'] = today
    const text = doc.toMarkdown()
    if (text === snapshot.content) return 'unchanged'
    const result = await io.save(rel, text, snapshot.version)
    if (result.saved) return 'saved'
    snapshot = result.current
  }
  throw new Error(`${rel} kept changing while it was being written. Run again.`)
}

/** One line per match, for a command that has to refuse to guess. */
export function describeMatches(matches: Array<{ path: string }>, base: string): string {
  return matches.map((m) => `  ${path.relative(base, m.path)}`).join('\n')
}
