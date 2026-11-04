/**
 * HubSpot records as the commands report them: a few plain fields, the
 * owner's name, a link into HubSpot, and deals with their stage in words.
 */

import type { Company, Contact, Deal, HubSpotClient, Stage } from './client.ts'
import { contactName } from './mapping.ts'

export type DealRow = { id: string; name: string; stage: string; closed: boolean; amount?: string; url?: string }
export type ContactRow = { id: string; name: string; email?: string; title?: string; company?: string; lifecycle?: string; owner?: string; url?: string }
export type CompanyRow = { id: string; name: string; domain?: string; industry?: string; lifecycle?: string; owner?: string; url?: string }

export function stageOf(stages: Record<string, Stage>, id: string | null | undefined): { label: string; closed: boolean } {
  const stage = id ? stages[id] : undefined
  return stage ? { label: `${stage.pipeline} / ${stage.label}`, closed: stage.closed } : { label: id ?? 'no stage', closed: false }
}

export async function dealRow(client: HubSpotClient, deal: Deal): Promise<DealRow> {
  const stage = stageOf(await client.dealStages(), deal.properties.dealstage)
  const url = await client.recordUrl('deal', deal.id)
  return {
    id: deal.id,
    name: deal.properties.dealname ?? `deal ${deal.id}`,
    stage: stage.label,
    closed: stage.closed,
    ...(deal.properties.amount ? { amount: deal.properties.amount } : {}),
    ...(url ? { url } : {}),
  }
}

export async function contactRow(client: HubSpotClient, contact: Contact): Promise<ContactRow> {
  const p = contact.properties
  const [owner, url] = await Promise.all([client.ownerName(p.hubspot_owner_id), client.recordUrl('contact', contact.id)])
  return {
    id: contact.id,
    name: contactName(contact),
    ...(p.email ? { email: p.email } : {}),
    ...(p.jobtitle ? { title: p.jobtitle } : {}),
    ...(p.company ? { company: p.company } : {}),
    ...(p.lifecyclestage ? { lifecycle: p.lifecyclestage } : {}),
    ...(owner ? { owner } : {}),
    ...(url ? { url } : {}),
  }
}

export async function companyRow(client: HubSpotClient, company: Company): Promise<CompanyRow> {
  const p = company.properties
  const [owner, url] = await Promise.all([client.ownerName(p.hubspot_owner_id), client.recordUrl('company', company.id)])
  return {
    id: company.id,
    name: p.name ?? `company ${company.id}`,
    ...(p.domain ? { domain: p.domain } : {}),
    ...(p.industry ? { industry: p.industry } : {}),
    ...(p.lifecyclestage ? { lifecycle: p.lifecyclestage } : {}),
    ...(owner ? { owner } : {}),
    ...(url ? { url } : {}),
  }
}

/** Open deals first, then the rest, each group by name. */
export function sortDeals(rows: DealRow[]): DealRow[] {
  return [...rows].sort((a, b) => Number(a.closed) - Number(b.closed) || a.name.localeCompare(b.name))
}
