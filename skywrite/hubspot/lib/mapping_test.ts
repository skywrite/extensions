import { describe, expect, test } from 'bun:test'
import { OrganizationDocument, PersonDocument } from '@skywrite/core/models'
import { applyCompanyToOrg, applyContactToPerson, companyFromOrg, contactFromPerson, orgLink, personLink } from './mapping.ts'

const person = (yaml: string) => PersonDocument.fromMarkdown(`---\n${yaml}\n---\n\n# X\n`)
const org = (yaml: string) => OrganizationDocument.fromMarkdown(`---\n${yaml}\n---\n\n# X\n`)
const contact = (properties: Record<string, string | null>) => ({ id: '101', properties })

describe('person ← contact', () => {
  test('fills empty fields and links', () => {
    const doc = person('name: Jane Doe')
    const changes = applyContactToPerson(doc, contact({ email: 'jane@atlas.example', jobtitle: 'CTO', company: 'Atlas' }), '2026-09-26')
    expect(changes).toEqual(['email.business: jane@atlas.example', 'title: CTO', 'orgs.current: Atlas', 'hubspot.contact: 101'])
    expect(personLink(doc)).toEqual({ contact: '101', fetched: '2026-09-26' })
  })
  test('never overwrites what the file holds', () => {
    const doc = person('name: Jane Doe\ntitle: Founder\norg: Atlas\nemail:\n  personal: jane@home.example')
    const changes = applyContactToPerson(doc, contact({ email: 'jane@atlas.example', jobtitle: 'CTO', company: 'Other' }), '2026-09-26')
    expect(changes).toEqual(['hubspot.contact: 101'])
    expect(doc.title).toBe('Founder')
    expect(doc.org).toBe('Atlas')
  })
})

describe('person → contact', () => {
  test('sends only what the file holds', () => {
    expect(contactFromPerson(person('name: Jane Q Doe\ntitle: CTO\norg: Atlas\nemail:\n  business: jane@atlas.example'))).toEqual({
      firstname: 'Jane',
      lastname: 'Q Doe',
      email: 'jane@atlas.example',
      jobtitle: 'CTO',
      company: 'Atlas',
    })
    expect(contactFromPerson(person('name: Jane'))).toEqual({ firstname: 'Jane' })
  })
})

describe('org ⇄ company', () => {
  test('fills the site from the domain and links', () => {
    const doc = org('name: Atlas')
    expect(applyCompanyToOrg(doc, { id: '7', properties: { domain: 'atlas.example' } }, '2026-09-26')).toEqual(['site: https://atlas.example', 'hubspot.company: 7'])
    expect(orgLink(doc).company).toBe('7')
  })
  test('sends name, domain and site', () => {
    expect(companyFromOrg(org('name: Atlas\nsite: https://www.atlas.example/about'))).toEqual({
      name: 'Atlas',
      domain: 'atlas.example',
      website: 'https://www.atlas.example/about',
    })
  })
})
