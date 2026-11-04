/**
 * HubSpot over plain fetch, with zod for the fields Sky reads.
 * Every call carries the service key as a bearer token. A refusal names
 * the scope HubSpot wanted, so a missing scope reads as a sentence, not a 403.
 */

import { z } from 'zod'

export const HUBSPOT_BASE_URL = 'https://api.hubapi.com'

/** One HubSpot call may take this long; the search endpoint answers in well under a second. */
export const REQUEST_TIMEOUT_MS = 30_000

export type HubSpotErrorKind = 'unauthorized' | 'missing-scope' | 'not-found' | 'request'

export class HubSpotError extends Error {
  constructor(
    message: string,
    readonly kind: HubSpotErrorKind,
    readonly status?: number,
    readonly scopes: string[] = [],
  ) {
    super(message)
    this.name = 'HubSpotError'
  }
}

const propertiesOf = <T extends z.ZodRawShape>(shape: T) =>
  z.object({ id: z.string(), properties: z.object(shape).partial() })

export const ContactSchema = propertiesOf({
  firstname: z.string().nullable(),
  lastname: z.string().nullable(),
  email: z.string().nullable(),
  jobtitle: z.string().nullable(),
  company: z.string().nullable(),
  hubspot_owner_id: z.string().nullable(),
  lifecyclestage: z.string().nullable(),
  hs_lastmodifieddate: z.string().nullable(),
})
export type Contact = z.infer<typeof ContactSchema>
export const CONTACT_PROPERTIES = Object.keys(ContactSchema.shape.properties.shape)

export const CompanySchema = propertiesOf({
  name: z.string().nullable(),
  domain: z.string().nullable(),
  website: z.string().nullable(),
  industry: z.string().nullable(),
  hubspot_owner_id: z.string().nullable(),
  lifecyclestage: z.string().nullable(),
  hs_lastmodifieddate: z.string().nullable(),
})
export type Company = z.infer<typeof CompanySchema>
export const COMPANY_PROPERTIES = Object.keys(CompanySchema.shape.properties.shape)

export const DealSchema = propertiesOf({
  dealname: z.string().nullable(),
  dealstage: z.string().nullable(),
  pipeline: z.string().nullable(),
  amount: z.string().nullable(),
  closedate: z.string().nullable(),
  hubspot_owner_id: z.string().nullable(),
  hs_lastmodifieddate: z.string().nullable(),
})
export type Deal = z.infer<typeof DealSchema>
export const DEAL_PROPERTIES = Object.keys(DealSchema.shape.properties.shape)

export const MeetingActivitySchema = propertiesOf({
  hs_timestamp: z.string().nullable(),
  hs_meeting_title: z.string().nullable(),
  hs_meeting_outcome: z.string().nullable(),
})
export type MeetingActivity = z.infer<typeof MeetingActivitySchema>

/** HubSpot's own association type ids, from its documented table. */
export const ASSOCIATION = { meetingToContact: 200, meetingToCompany: 188, meetingToDeal: 212 } as const

export type Stage = { label: string; pipeline: string; closed: boolean }

export type MeetingActivityInput = {
  title: string
  /** HTML: HubSpot renders a meeting's body as rich text */
  html: string
  /** ISO instant the meeting started */
  startedAt: string
  /** ISO instant it ended; an hour after the start when unknown */
  endedAt?: string
  contactIds?: string[]
  companyIds?: string[]
  dealIds?: string[]
}

const AssociationsSchema = z.object({ results: z.array(z.object({ toObjectId: z.union([z.string(), z.number()]) })) })
const SearchSchema = z.object({ total: z.number(), results: z.array(z.object({ id: z.string(), properties: z.record(z.string(), z.string().nullable()) })) })
const OwnerSchema = z.object({ id: z.string(), firstName: z.string().nullish(), lastName: z.string().nullish(), email: z.string().nullish() })

type Filter = { propertyName: string; operator: 'EQ'; value: string }

export type HubSpotClientOptions = { baseUrl?: string; fetchFn?: typeof fetch; signal?: AbortSignal }

export class HubSpotClient {
  private readonly baseUrl: string
  private readonly fetchFn: typeof fetch
  private readonly signal: AbortSignal | undefined
  private stages: Promise<Record<string, Stage>> | null = null
  private internal: Promise<Set<string>> | null = null
  private portal: Promise<string | null> | null = null

  constructor(
    private readonly key: string,
    options: HubSpotClientOptions = {},
  ) {
    this.baseUrl = options.baseUrl ?? HUBSPOT_BASE_URL
    this.fetchFn = options.fetchFn ?? fetch
    this.signal = options.signal
  }

  /** One HTTP call; a non-2xx answer becomes a HubSpotError with its kind and any scopes it named. */
  async request(method: string, path: string, body?: unknown): Promise<unknown> {
    // Sky's signal, when a command runs under one, and a ceiling of its own: a
    // call HubSpot never answers must not hold a command or a page forever.
    const signal = this.signal ? AbortSignal.any([this.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    let response: Response
    try {
      response = await this.fetchFn(new URL(path, this.baseUrl), {
        method,
        headers: { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal,
      })
    } catch (error) {
      if (this.signal?.aborted) throw new HubSpotError('The command was stopped.', 'request')
      if ((error as Error).name === 'TimeoutError') throw new HubSpotError('HubSpot did not answer within thirty seconds.', 'request')
      throw new HubSpotError(`HubSpot could not be reached: ${(error as Error).message}`, 'request')
    }
    if (response.status === 204) return null
    const json: unknown = await response.json().catch(() => ({}))
    if (response.ok) return json
    const detail = (json ?? {}) as { message?: string; category?: string; errors?: Array<{ context?: { requiredGranularScopes?: string[] } }> }
    const scopes = (detail.errors ?? []).flatMap((e) => e.context?.requiredGranularScopes ?? [])
    if (response.status === 401) throw new HubSpotError('HubSpot no longer accepts the stored key.', 'unauthorized', 401)
    if (response.status === 403 && detail.category === 'MISSING_SCOPES')
      throw new HubSpotError(`The key lacks a scope HubSpot wants here: ${scopes.join(', ') || 'unnamed'}.`, 'missing-scope', 403, scopes)
    if (response.status === 404) throw new HubSpotError('HubSpot has no such record.', 'not-found', 404)
    throw new HubSpotError(`HubSpot answered ${response.status}: ${detail.message ?? 'no message'}`, 'request', response.status)
  }

  /** A read that answers null for a record HubSpot no longer has. */
  async orNull<T>(read: Promise<T>): Promise<T | null> {
    try {
      return await read
    } catch (error) {
      if (error instanceof HubSpotError && error.kind === 'not-found') return null
      throw error
    }
  }

  private async search(object: 'contacts' | 'companies' | 'deals', filters: Filter[], properties: string[], query?: string) {
    return SearchSchema.parse(
      await this.request('POST', `/crm/v3/objects/${object}/search`, {
        ...(query ? { query } : {}),
        ...(filters.length ? { filterGroups: [{ filters }] } : {}),
        properties,
        limit: 10,
      }),
    )
  }

  private async associated(object: string, id: string, to: string): Promise<string[]> {
    const assoc = AssociationsSchema.parse(await this.request('GET', `/crm/v4/objects/${object}/${id}/associations/${to}?limit=100`))
    return assoc.results.map((r) => String(r.toObjectId))
  }

  // ── contacts ──────────────────────────────────────────────────────

  async contact(id: string): Promise<Contact> {
    return ContactSchema.parse(await this.request('GET', `/crm/v3/objects/contacts/${id}?properties=${CONTACT_PROPERTIES.join(',')}`))
  }

  async contactByEmail(email: string): Promise<Contact | null> {
    const found = await this.search('contacts', [{ propertyName: 'email', operator: 'EQ', value: email.toLowerCase() }], CONTACT_PROPERTIES)
    return found.results[0] ? ContactSchema.parse(found.results[0]) : null
  }

  async contactsByName(name: string): Promise<Contact[]> {
    return (await this.search('contacts', [], CONTACT_PROPERTIES, name)).results.map((r) => ContactSchema.parse(r))
  }

  async createContact(properties: Record<string, string>): Promise<Contact> {
    return ContactSchema.parse(await this.request('POST', '/crm/v3/objects/contacts', { properties }))
  }

  async updateContact(id: string, properties: Record<string, string>): Promise<Contact> {
    return ContactSchema.parse(await this.request('PATCH', `/crm/v3/objects/contacts/${id}`, { properties }))
  }

  /** The company a contact is associated with, when there is one. */
  async companyOfContact(contactId: string): Promise<Company | null> {
    const [id] = await this.associated('contacts', contactId, 'companies')
    return id === undefined ? null : this.company(id)
  }

  // ── companies ─────────────────────────────────────────────────────

  async company(id: string): Promise<Company> {
    return CompanySchema.parse(await this.request('GET', `/crm/v3/objects/companies/${id}?properties=${COMPANY_PROPERTIES.join(',')}`))
  }

  async companyByDomain(domain: string): Promise<Company | null> {
    const found = await this.search('companies', [{ propertyName: 'domain', operator: 'EQ', value: domain.toLowerCase() }], COMPANY_PROPERTIES)
    return found.results[0] ? CompanySchema.parse(found.results[0]) : null
  }

  async companiesByName(name: string): Promise<Company[]> {
    return (await this.search('companies', [], COMPANY_PROPERTIES, name)).results.map((r) => CompanySchema.parse(r))
  }

  async createCompany(properties: Record<string, string>): Promise<Company> {
    return CompanySchema.parse(await this.request('POST', '/crm/v3/objects/companies', { properties }))
  }

  async updateCompany(id: string, properties: Record<string, string>): Promise<Company> {
    return CompanySchema.parse(await this.request('PATCH', `/crm/v3/objects/companies/${id}`, { properties }))
  }

  // ── deals ─────────────────────────────────────────────────────────

  async deal(id: string): Promise<Deal> {
    return DealSchema.parse(await this.request('GET', `/crm/v3/objects/deals/${id}?properties=${DEAL_PROPERTIES.join(',')}`))
  }

  async dealsOf(object: 'contacts' | 'companies', id: string): Promise<Deal[]> {
    const ids = await this.associated(object, id, 'deals')
    if (!ids.length) return []
    const batch = z.object({ results: z.array(DealSchema) }).parse(
      await this.request('POST', '/crm/v3/objects/deals/batch/read', { inputs: ids.map((dealId) => ({ id: dealId })), properties: DEAL_PROPERTIES }),
    )
    return batch.results
  }

  /** Stage id → its label, pipeline and whether it closes the deal. Read once per client. */
  dealStages(): Promise<Record<string, Stage>> {
    this.stages ??= (async () => {
      const pipelines = z
        .object({
          results: z.array(
            z.object({
              label: z.string(),
              stages: z.array(z.object({ id: z.string(), label: z.string(), metadata: z.record(z.string(), z.unknown()).optional() })),
            }),
          ),
        })
        .parse(await this.request('GET', '/crm/v3/pipelines/deals'))
      const stages: Record<string, Stage> = {}
      for (const pipeline of pipelines.results) {
        for (const stage of pipeline.stages) {
          stages[stage.id] = { label: stage.label, pipeline: pipeline.label, closed: String(stage.metadata?.isClosed) === 'true' }
        }
      }
      return stages
    })()
    return this.stages
  }

  // ── meetings ──────────────────────────────────────────────────────

  async createMeetingActivity(input: MeetingActivityInput): Promise<MeetingActivity> {
    const link = (ids: string[] | undefined, associationTypeId: number) =>
      (ids ?? []).map((id) => ({ to: { id }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId }] }))
    return MeetingActivitySchema.parse(
      await this.request('POST', '/crm/v3/objects/meetings', {
        properties: meetingProperties(input),
        associations: [
          ...link(input.contactIds, ASSOCIATION.meetingToContact),
          ...link(input.companyIds, ASSOCIATION.meetingToCompany),
          ...link(input.dealIds, ASSOCIATION.meetingToDeal),
        ],
      }),
    )
  }

  /** Rewrite an activity Sky sent before, and add any association it lacks. */
  async updateMeetingActivity(id: string, input: MeetingActivityInput): Promise<MeetingActivity> {
    const activity = MeetingActivitySchema.parse(await this.request('PATCH', `/crm/v3/objects/meetings/${id}`, { properties: meetingProperties(input) }))
    const pairs: Array<[string, string[] | undefined, number]> = [
      ['contacts', input.contactIds, ASSOCIATION.meetingToContact],
      ['companies', input.companyIds, ASSOCIATION.meetingToCompany],
      ['deals', input.dealIds, ASSOCIATION.meetingToDeal],
    ]
    for (const [to, ids, typeId] of pairs) {
      for (const toId of ids ?? []) {
        await this.request('PUT', `/crm/v4/objects/meetings/${id}/associations/${to}/${toId}`, [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: typeId }])
      }
    }
    return activity
  }

  /** The companies a deal is with. */
  async companiesOfDeal(dealId: string): Promise<Company[]> {
    const ids = await this.associated('deals', dealId, 'companies')
    return Promise.all(ids.map((id) => this.company(id)))
  }

  // ── people and the portal ─────────────────────────────────────────

  /**
   * The email domains of the portal's own users: the side of every deal
   * that is not the customer. A company or contact on one of these is never
   * where a meeting update goes.
   */
  internalDomains(): Promise<Set<string>> {
    this.internal ??= (async () => {
      const domains = new Set<string>()
      let after: string | undefined
      for (let page = 0; page < 10; page++) {
        const owners = z
          .object({ results: z.array(OwnerSchema), paging: z.object({ next: z.object({ after: z.string() }).optional() }).optional() })
          .parse(await this.request('GET', `/crm/v3/owners?limit=100${after ? `&after=${after}` : ''}`))
        for (const owner of owners.results) {
          const domain = owner.email?.split('@')[1]?.toLowerCase()
          if (domain) domains.add(domain)
        }
        after = owners.paging?.next?.after
        if (!after) break
      }
      return domains
    })().catch(() => new Set<string>())
    return this.internal
  }

  async ownerName(id: string | null | undefined): Promise<string | null> {
    if (!id) return null
    try {
      const owner = OwnerSchema.parse(await this.request('GET', `/crm/v3/owners/${id}`))
      return [owner.firstName, owner.lastName].filter(Boolean).join(' ').trim() || owner.email || null
    } catch (error) {
      if (error instanceof HubSpotError && (error.kind === 'not-found' || error.kind === 'missing-scope')) return null
      throw error
    }
  }

  /** The portal id, for links into HubSpot's own pages. */
  portalId(): Promise<string | null> {
    this.portal ??= this.request('GET', '/account-info/v3/details')
      .then((json) => {
        const id = (json as { portalId?: number | string }).portalId
        return id === undefined ? null : String(id)
      })
      .catch(() => null)
    return this.portal
  }

  async recordUrl(kind: 'contact' | 'company' | 'deal', id: string): Promise<string | null> {
    const portal = await this.portalId()
    if (!portal) return null
    const type = { contact: '0-1', company: '0-2', deal: '0-3' }[kind]
    return `https://app.hubspot.com/contacts/${portal}/record/${type}/${id}`
  }
}

function meetingProperties(input: MeetingActivityInput): Record<string, string> {
  const ended = input.endedAt ?? new Date(new Date(input.startedAt).getTime() + 60 * 60 * 1000).toISOString()
  return {
    hs_timestamp: input.startedAt,
    hs_meeting_start_time: input.startedAt,
    hs_meeting_end_time: ended,
    hs_meeting_title: input.title,
    hs_meeting_body: input.html,
    hs_meeting_outcome: 'COMPLETED',
  }
}

// ── the scope probe ─────────────────────────────────────────────────

export type ScopeCheck = { what: string; ok: boolean; scopes: string[] }

/**
 * One call per thing the extension does, reading the scopes each refusal
 * names. Writes probe with a record id no portal has and no properties, so
 * they can never change anything: a scope refusal is a 403, a permitted
 * write answers 400 or 404.
 */
export async function checkScopes(client: HubSpotClient): Promise<ScopeCheck[]> {
  const none = '99999999999999'
  const probes: Array<{ what: string; method: string; path: string; body?: unknown }> = [
    { what: 'read contacts', method: 'GET', path: '/crm/v3/objects/contacts?limit=1' },
    { what: 'read companies', method: 'GET', path: '/crm/v3/objects/companies?limit=1' },
    { what: 'read deals', method: 'GET', path: '/crm/v3/objects/deals?limit=1' },
    { what: 'write contacts', method: 'PATCH', path: `/crm/v3/objects/contacts/${none}`, body: { properties: {} } },
    { what: 'write companies', method: 'PATCH', path: `/crm/v3/objects/companies/${none}`, body: { properties: {} } },
    { what: 'write deals', method: 'PATCH', path: `/crm/v3/objects/deals/${none}`, body: { properties: {} } },
    { what: 'log meetings', method: 'PATCH', path: `/crm/v3/objects/meetings/${none}`, body: { properties: {} } },
    { what: 'name owners', method: 'GET', path: '/crm/v3/owners?limit=1' },
  ]
  const checks: ScopeCheck[] = []
  for (const probe of probes) {
    try {
      await client.request(probe.method, probe.path, probe.body)
      checks.push({ what: probe.what, ok: true, scopes: [] })
    } catch (error) {
      if (error instanceof HubSpotError && error.kind === 'missing-scope') checks.push({ what: probe.what, ok: false, scopes: error.scopes })
      else if (error instanceof HubSpotError && (error.status === 400 || error.status === 404)) checks.push({ what: probe.what, ok: true, scopes: [] })
      else throw error
    }
  }
  return checks
}
