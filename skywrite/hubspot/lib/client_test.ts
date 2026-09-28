import { describe, expect, test } from 'bun:test'
import { ASSOCIATION, checkScopes, HubSpotClient, HubSpotError } from './client.ts'

type Call = { method: string; path: string; body?: unknown }

/** A HubSpot that answers from a script, remembering what it was asked. */
function fake(answer: (call: Call) => { status?: number; json?: unknown }) {
  const calls: Call[] = []
  const fetchFn = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = input instanceof URL ? input : new URL(String(input))
    const call: Call = { method: init?.method ?? 'GET', path: url.pathname + url.search }
    if (typeof init?.body === 'string') call.body = JSON.parse(init.body)
    calls.push(call)
    const { status = 200, json = {} } = answer(call)
    return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return { calls, client: new HubSpotClient('pat-test', { fetchFn }) }
}

const contact = { id: '7', properties: { firstname: 'Jane', lastname: 'Doe', email: 'jane@atlas.example' } }

describe('reads', () => {
  test('a contact by email is a search with one EQ filter, lowercased', async () => {
    const { calls, client } = fake(() => ({ json: { total: 1, results: [contact] } }))
    const found = await client.contactByEmail('Jane@Atlas.example')
    expect(found?.id).toBe('7')
    expect(calls[0]).toMatchObject({
      method: 'POST',
      path: '/crm/v3/objects/contacts/search',
      body: { filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: 'jane@atlas.example' }] }], limit: 10 },
    })
    expect((calls[0].body as { properties: string[] }).properties).toContain('jobtitle')
  })

  test('the deals of a company: the association list, then one batch read', async () => {
    const { calls, client } = fake((call) =>
      call.path.includes('/associations/deals')
        ? { json: { results: [{ toObjectId: 11 }, { toObjectId: '12' }] } }
        : { json: { results: [{ id: '11', properties: { dealname: 'A' } }, { id: '12', properties: { dealname: 'B' } }] } },
    )
    const deals = await client.dealsOf('companies', '5')
    expect(deals.map((d) => d.properties.dealname)).toEqual(['A', 'B'])
    expect(calls[1]).toMatchObject({ method: 'POST', path: '/crm/v3/objects/deals/batch/read', body: { inputs: [{ id: '11' }, { id: '12' }] } })
  })

  test('stages are read once per client and say when a stage closes the deal', async () => {
    const { calls, client } = fake(() => ({
      json: { results: [{ label: 'Sales', stages: [{ id: 's1', label: 'Open', metadata: { isClosed: 'false' } }, { id: 's2', label: 'Won', metadata: { isClosed: 'true' } }] }] },
    }))
    expect((await client.dealStages()).s2).toEqual({ label: 'Won', pipeline: 'Sales', closed: true })
    await client.dealStages()
    expect(calls).toHaveLength(1)
  })
})

describe('a meeting on a deal', () => {
  test('creates a completed meeting with the file times and every association type', async () => {
    const { calls, client } = fake(() => ({ json: { id: '900', properties: { hs_timestamp: '2026-01-20T14:00:00.000Z' } } }))
    await client.createMeetingActivity({
      title: 'Renewal',
      html: '<p>Went well.</p>',
      startedAt: '2026-01-20T14:00:00.000Z',
      contactIds: ['7'],
      companyIds: ['5'],
      dealIds: ['11'],
    })
    const body = calls[0].body as { properties: Record<string, string>; associations: Array<{ to: { id: string }; types: Array<{ associationTypeId: number }> }> }
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/crm/v3/objects/meetings' })
    expect(body.properties).toMatchObject({
      hs_meeting_title: 'Renewal',
      hs_meeting_body: '<p>Went well.</p>',
      hs_meeting_outcome: 'COMPLETED',
      hs_timestamp: '2026-01-20T14:00:00.000Z',
      hs_meeting_start_time: '2026-01-20T14:00:00.000Z',
      hs_meeting_end_time: '2026-01-20T15:00:00.000Z',
    })
    expect(body.associations.map((a) => [a.to.id, a.types[0].associationTypeId])).toEqual([
      ['7', ASSOCIATION.meetingToContact],
      ['5', ASSOCIATION.meetingToCompany],
      ['11', ASSOCIATION.meetingToDeal],
    ])
  })

  test('rewriting one Sky sent before patches it and re-asserts its associations', async () => {
    const { calls, client } = fake(() => ({ json: { id: '900', properties: {} } }))
    await client.updateMeetingActivity('900', { title: 'Renewal', html: '<p>x</p>', startedAt: '2026-01-20T14:00:00.000Z', dealIds: ['11'] })
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'PATCH /crm/v3/objects/meetings/900',
      'PUT /crm/v4/objects/meetings/900/associations/deals/11',
    ])
  })
})

describe('what HubSpot refuses', () => {
  const answer = (status: number, json: unknown) => fake(() => ({ status, json }))

  test('a rejected key', async () => {
    const { client } = answer(401, { message: 'no' })
    await expect(client.contact('1')).rejects.toMatchObject({ kind: 'unauthorized' })
  })

  test('a missing scope names the scopes HubSpot wants', async () => {
    const { client } = answer(403, { category: 'MISSING_SCOPES', errors: [{ context: { requiredGranularScopes: ['crm.objects.owners.read'] } }] })
    const error = await client.ownerName('1').catch((e) => e)
    expect(error).toBeNull() // owner names degrade to none
    await expect(client.contact('1')).rejects.toMatchObject({ kind: 'missing-scope', scopes: ['crm.objects.owners.read'] })
  })

  test('a record that is gone', async () => {
    const { client } = answer(404, { message: 'gone' })
    await expect(client.contact('1')).rejects.toMatchObject({ kind: 'not-found' })
    expect(await client.orNull(client.contact('1'))).toBeNull()
  })

  test('anything else carries the status', async () => {
    const { client } = answer(500, { message: 'boom' })
    await expect(client.contact('1')).rejects.toMatchObject({ kind: 'request', status: 500 })
  })

  test('a HubSpot that never answers is reported, not waited on forever', async () => {
    const fetchFn = ((_: unknown, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' }))))) as typeof fetch
    const client = new HubSpotClient('pat-test', { fetchFn, signal: AbortSignal.timeout(20) })
    const error = await client.contact('1').catch((e) => e)
    expect(error).toBeInstanceOf(HubSpotError)
  })
})

describe('checkScopes', () => {
  test('reads permission from the refusals, and a write probe that reaches the record check as allowed', async () => {
    const { client } = fake((call) => {
      if (call.path.startsWith('/crm/v3/owners')) return { status: 403, json: { category: 'MISSING_SCOPES', errors: [{ context: { requiredGranularScopes: ['crm.objects.owners.read'] } }] } }
      if (call.method === 'PATCH') return { status: 404, json: { message: 'no such record' } }
      return { json: { results: [] } }
    })
    const checks = await checkScopes(client)
    expect(checks.find((c) => c.what === 'name owners')).toEqual({ what: 'name owners', ok: false, scopes: ['crm.objects.owners.read'] })
    expect(checks.find((c) => c.what === 'write deals')).toEqual({ what: 'write deals', ok: true, scopes: [] })
    expect(checks.every((c) => c.what !== 'name owners' ? c.ok : true)).toBe(true)
  })
})
