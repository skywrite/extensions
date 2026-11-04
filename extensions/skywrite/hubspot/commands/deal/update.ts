import * as path from 'node:path'
import { AIChatTool, Arg, Command, CommandResult, Flag } from '@skywrite/commands'
import type { CommandArgs, CommandDescription, InferParams } from '@skywrite/commands'
import { shouldAsk } from '../../lib/ask.ts'
import { type Company, type Contact, type Deal, HubSpotClient, HubSpotError } from '../../lib/client.ts'
import { markdownToHtml } from '../../lib/html.ts'
import { contactName, orgLink, personLink } from '../../lib/mapping.ts'
import { attendeeNames, meetingInstants, meetingLink, readMeetingFile, relNames, setMeetingLink, updateText, updateTitle } from '../../lib/meeting.ts'
import { MeetingDocument } from '@skywrite/core/models'
import { emailOfPerson, findOrgs, findPeople, hostOf, saveDocument, todayOf } from '../../lib/notebook.ts'
import { type DealRow, dealRow, sortDeals } from '../../lib/records.ts'
import { loadServiceKey, NO_KEY_MESSAGE } from '../../lib/secrets.ts'
import { loadSettings } from '../../lib/settings.ts'

const params = {
  meeting: Arg.string('The meeting file: its path, from the notebook folder or absolute'),
  deal: Flag.string('The HubSpot deal id, when more than one open deal fits'),
  dryRun: Flag.bool('Show what would be sent, and to which deal, without sending', { default: false }),
  yes: Flag.bool('Send without asking first', { default: false }),
}

type Params = InferParams<typeof params>

type Named = { id: string; name: string }

export type DealUpdatePlan = {
  path: string
  title: string
  /** The markdown sent, per the extension's setting */
  text: string
  sends: string
  startedAt: string
  endedAt?: string
  contacts: Named[]
  companies: Named[]
  /** Names from the meeting that did not reach a HubSpot contact, and why */
  unresolved: string[]
  /** The open deals the people and companies have */
  deals: DealRow[]
  /** The deal the update goes on */
  deal: DealRow | null
  /** The HubSpot meeting this file already sent, rewritten rather than added to */
  existing: string | null
}

type Result = DealUpdatePlan & { sent: boolean; activity?: string }

@AIChatTool({ needsApproval: true })
export default class HubSpotDealUpdateTask extends Command {
  static override description: CommandDescription = {
    name: 'hubspot:deal:update',
    description: 'Send a meeting’s notes to HubSpot as a meeting on its deal.',
    descriptionLong: [
      'Reads the meeting file: who was there, the orgs it is filed under, when',
      'it happened, and its write-up. Finds the people and companies in',
      'HubSpot, then the open deal they share, and logs a completed meeting',
      'there, with the people and the company. The text is the summary,',
      'decisions and action items, or the full notes, per hubspot:settings.',
      'When more than one open deal fits, --deal picks one. --dry-run shows',
      'everything without sending. The HubSpot meeting id is recorded under',
      'hubspot: in the file, so running it again rewrites that meeting.',
    ],
    usage: [
      'sky hubspot:deal:update time/2026/09/21-27/09-24/actions/meetings/10-00_Zoom_Jane-Doe_Atlas-Renewal.md --dry-run',
      'sky hubspot:deal:update <meeting file> --deal 1234567',
    ],
    params,
  }

  async run({ args, context }: CommandArgs<Params>): Promise<CommandResult<Result>> {
    const { output, secrets, config, prompt } = context
    const key = await loadServiceKey(secrets)
    if (!key) return CommandResult.fail(NO_KEY_MESSAGE)
    const client = new HubSpotClient(key, { signal: context.signal })

    const found = await readMeetingFile(context, args.meeting)
    if (!found) return CommandResult.fail(`No meeting file at ${args.meeting}.`)
    const { path: file, doc } = found
    const rel = path.relative(config.DIR_BASE as string, file)

    const times = meetingInstants(file, doc, context.systemNow.timezone)
    if (!times) return CommandResult.fail(`${rel} is not under a day folder, so its date is unknown.`)
    const settings = await loadSettings(context)
    const text = updateText(doc, settings.upload)
    const title = updateTitle(doc)

    let plan: DealUpdatePlan
    try {
      plan = await planUpdate(context, client, doc, { rel, text, title, sends: settings.upload, ...times }, args.deal)
    } catch (error) {
      if (error instanceof HubSpotError) return CommandResult.fail(error.message)
      throw error
    }

    const describe = () => {
      output.log(`${plan.title} — ${plan.startedAt.slice(0, 16).replace('T', ' ')} UTC`)
      output.log(`  deal: ${plan.deal ? `${plan.deal.name} — ${plan.deal.stage}` : plan.deals.length > 1 ? 'more than one fits, see below' : 'none open'}`)
      if (plan.contacts.length) output.log(`  contacts: ${plan.contacts.map((c) => c.name).join(', ')}`)
      if (plan.companies.length) output.log(`  companies: ${plan.companies.map((c) => c.name).join(', ')}`)
      for (const name of plan.unresolved) output.log(`  not sent to: ${name}`)
      if (plan.existing) output.log(`  rewrites HubSpot meeting ${plan.existing}`)
      output.log(`  sends: ${plan.sends}\n`)
      output.log(plan.text.split('\n').map((l) => `    ${l}`).join('\n'))
    }

    if (args.dryRun) {
      describe()
      if (!plan.deal && plan.deals.length > 1) for (const d of plan.deals) output.log(`  --deal ${d.id}  ${d.name} — ${d.stage}`)
      return CommandResult.success({ ...plan, sent: false })
    }
    if (!plan.deal && plan.deals.length > 1) {
      const lines = plan.deals.map((d) => `  --deal ${d.id}  ${d.name} — ${d.stage}`)
      return CommandResult.fail(`More than one open deal fits this meeting:\n${lines.join('\n')}\nRun again with one of them.`, { ...plan, sent: false })
    }
    if (!plan.deal && plan.contacts.length === 0 && plan.companies.length === 0) {
      return CommandResult.fail('Nothing in HubSpot to put this meeting on: no contact, company or deal was found for it.', { ...plan, sent: false })
    }

    if (shouldAsk(context, args.yes)) {
      describe()
      const ok = await prompt.confirm({ message: 'Send this to HubSpot?', initial: true })
      if (!ok) return CommandResult.fail('Not sent.', { ...plan, sent: false })
    }

    let activity
    try {
      const input = {
        title: plan.title,
        html: markdownToHtml(plan.text),
        startedAt: plan.startedAt,
        ...(plan.endedAt ? { endedAt: plan.endedAt } : {}),
        contactIds: plan.contacts.map((c) => c.id),
        companyIds: plan.companies.map((c) => c.id),
        dealIds: plan.deal ? [plan.deal.id] : [],
      }
      activity = plan.existing ? await client.orNull(client.updateMeetingActivity(plan.existing, input)) : null
      activity ??= await client.createMeetingActivity(input)
    } catch (error) {
      if (error instanceof HubSpotError) return CommandResult.fail(error.message, { ...plan, sent: false })
      throw error
    }

    const today = todayOf(context)
    const link = { meeting: activity.id, ...(plan.deal ? { deal: plan.deal.id } : {}), updated: today }
    try {
      await saveDocument(context, file, MeetingDocument.fromMarkdown, (fresh) => setMeetingLink(fresh, link), today)
    } catch (error) {
      return CommandResult.fail(`Logged in HubSpot as meeting ${activity.id}, but the file could not be marked: ${(error as Error).message}`, { ...plan, sent: true, activity: activity.id })
    }

    output.log(`${plan.existing === activity.id ? 'Rewrote' : 'Logged'} HubSpot meeting ${activity.id}${plan.deal ? ` on ${plan.deal.name}` : ''}.`)
    if (plan.deal?.url) output.log(`  ${plan.deal.url}`)
    return CommandResult.success({ ...plan, sent: true, activity: activity.id })
  }
}

async function planUpdate(
  context: Parameters<typeof findPeople>[0],
  client: HubSpotClient,
  doc: Parameters<typeof meetingLink>[0],
  base: { rel: string; text: string; title: string; sends: string; startedAt: string; endedAt?: string },
  dealId: string | undefined,
): Promise<DealUpdatePlan> {
  const internal = await client.internalDomains()
  const isInternal = (address: string | null | undefined) => {
    const domain = address?.toLowerCase().replace(/^.*@/, '').replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '')
    return Boolean(domain && internal.has(domain))
  }
  const contacts: Contact[] = []
  const unresolved: string[] = []
  for (const name of attendeeNames(doc)) {
    const people = await findPeople(context, name)
    if (people.length !== 1) {
      unresolved.push(`${name} (${people.length ? 'more than one person file' : 'no person file'})`)
      continue
    }
    const person = people[0].doc
    const linked = personLink(person).contact
    let contact = linked ? await client.orNull(client.contact(linked)) : null
    if (!contact) {
      const email = emailOfPerson(person)
      if (email) contact = await client.contactByEmail(email)
    }
    if (!contact) unresolved.push(`${name} (not in HubSpot)`)
    else if (isInternal(contact.properties.email)) unresolved.push(`${name} (on your own team)`)
    else contacts.push(contact)
  }

  const companies = new Map<string, Company>()
  for (const name of relNames(doc)) {
    const orgs = await findOrgs(context, name)
    if (orgs.length !== 1) continue
    const org = orgs[0].doc
    const linked = orgLink(org).company
    let company = linked ? await client.orNull(client.company(linked)) : null
    if (!company) {
      const host = hostOf(org.site)
      if (host) company = await client.companyByDomain(host)
    }
    if (company && !isInternal(company.properties.domain)) companies.set(company.id, company)
  }
  for (const contact of contacts) {
    const company = await client.companyOfContact(contact.id)
    if (company && !isInternal(company.properties.domain)) companies.set(company.id, company)
  }

  const seen = new Map<string, Deal>()
  for (const id of companies.keys()) for (const deal of await client.dealsOf('companies', id)) seen.set(deal.id, deal)
  for (const contact of contacts) for (const deal of await client.dealsOf('contacts', contact.id)) seen.set(deal.id, deal)
  const rows = await Promise.all([...seen.values()].map((deal) => dealRow(client, deal)))
  const open = sortDeals(rows.filter((row) => !row.closed))

  const link = meetingLink(doc)
  let deal: DealRow | null = null
  if (dealId) deal = await dealRow(client, await client.deal(dealId))
  else if (link.deal && open.some((d) => d.id === link.deal)) deal = open.find((d) => d.id === link.deal) ?? null
  else if (open.length === 1) deal = open[0]
  if (deal) {
    for (const company of await client.companiesOfDeal(deal.id)) {
      if (!isInternal(company.properties.domain)) companies.set(company.id, company)
    }
  }

  return {
    path: base.rel,
    title: base.title,
    text: base.text,
    sends: base.sends,
    startedAt: base.startedAt,
    ...(base.endedAt ? { endedAt: base.endedAt } : {}),
    contacts: contacts.map((c) => ({ id: c.id, name: contactName(c) })),
    companies: [...companies.values()].map((c) => ({ id: c.id, name: c.properties.name ?? `company ${c.id}` })),
    unresolved,
    deals: open,
    deal,
    existing: link.meeting ?? null,
  }
}
