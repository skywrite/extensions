/**
 * How a person file and a HubSpot contact, an org file and a HubSpot
 * company, map onto each other.
 *
 * Fetch fills only empty fields — the notebook's own law for people/ — and
 * records the link under one frontmatter key named after the extension's
 * handle, so a second HubSpot extension never touches these marks and a
 * removed one leaves them findable. Upload sends what the file holds and
 * never invents a value.
 */

import type { OrganizationDocument, PersonDocument } from '@skywrite/core/models'
import type { Company, Contact } from './client.ts'
import { emailOfPerson, hostOf } from './notebook.ts'

/** The frontmatter key: the extension's handle. */
export const HANDLE = 'hubspot'

export type PersonLink = { contact?: string; fetched?: string; uploaded?: string }
export type OrgLink = { company?: string; fetched?: string; uploaded?: string }

function linkOf<T>(doc: PersonDocument | OrganizationDocument): T {
  const raw = doc.yaml[HANDLE]
  return (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as T
}

export const personLink = (doc: PersonDocument): PersonLink => linkOf<PersonLink>(doc)
export const orgLink = (doc: OrganizationDocument): OrgLink => linkOf<OrgLink>(doc)

export function setLink(doc: PersonDocument | OrganizationDocument, link: PersonLink | OrgLink): void {
  doc.yaml[HANDLE] = { ...linkOf<Record<string, unknown>>(doc), ...link }
}

const has = (value: unknown): boolean =>
  value !== null && value !== undefined && (Array.isArray(value) ? value.length > 0 : String(value).trim() !== '')

export function contactName(contact: Contact): string {
  return [contact.properties.firstname, contact.properties.lastname].filter(Boolean).join(' ').trim() || contact.properties.email || `contact ${contact.id}`
}

/** What a fetch changed, one line each, for the command's output. */
export type Change = string

/** HubSpot → person file: fill empty fields, record the link. */
export function applyContactToPerson(doc: PersonDocument, contact: Contact, today: string): Change[] {
  const changes: Change[] = []
  const p = contact.properties

  if (p.email && !has(doc.email.business) && !has(doc.email.personal)) {
    doc.yaml['email'] = { ...(doc.yaml['email'] as object | undefined), business: p.email }
    changes.push(`email.business: ${p.email}`)
  }
  if (p.jobtitle && !has(doc.yaml['title'])) {
    doc.yaml['title'] = p.jobtitle
    changes.push(`title: ${p.jobtitle}`)
  }
  if (p.company && !doc.org) {
    doc.yaml['orgs'] = { current: [p.company], past: doc.orgs.past }
    changes.push(`orgs.current: ${p.company}`)
  }

  const before = personLink(doc)
  setLink(doc, { contact: contact.id, fetched: today })
  if (before.contact !== contact.id) changes.push(`${HANDLE}.contact: ${contact.id}`)
  return changes
}

/** Person file → HubSpot contact: only what the file holds. */
export function contactFromPerson(doc: PersonDocument): Record<string, string> {
  const properties: Record<string, string> = {}
  const name = doc.name?.trim() ?? ''
  const [first, ...rest] = name.split(/\s+/)
  if (first) properties.firstname = first
  if (rest.length) properties.lastname = rest.join(' ')
  const email = emailOfPerson(doc)
  if (email) properties.email = email
  if (doc.title) properties.jobtitle = doc.title
  if (doc.org) properties.company = doc.org
  return properties
}

/** HubSpot → org file: fill the site, record the link. */
export function applyCompanyToOrg(doc: OrganizationDocument, company: Company, today: string): Change[] {
  const changes: Change[] = []
  const p = company.properties

  if (!has(doc.site)) {
    const site = p.website ? (p.website.includes('://') ? p.website : `https://${p.website}`) : p.domain ? `https://${p.domain}` : null
    if (site) {
      doc.yaml['site'] = site
      changes.push(`site: ${site}`)
    }
  }

  const before = orgLink(doc)
  setLink(doc, { company: company.id, fetched: today })
  if (before.company !== company.id) changes.push(`${HANDLE}.company: ${company.id}`)
  return changes
}

/** Org file → HubSpot company: only what the file holds. */
export function companyFromOrg(doc: OrganizationDocument): Record<string, string> {
  const properties: Record<string, string> = {}
  if (doc.name) properties.name = doc.name
  const host = hostOf(doc.site)
  if (host) properties.domain = host
  if (doc.site) properties.website = doc.site
  return properties
}
