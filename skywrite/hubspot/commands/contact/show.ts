import * as path from 'node:path'
import { AIChatTool, Arg, Command, CommandResult } from '@skywrite/commands'
import type { CommandArgs, CommandDescription, InferParams } from '@skywrite/commands'
import { type Contact, HubSpotClient, HubSpotError } from '../../lib/client.ts'
import { personLink } from '../../lib/mapping.ts'
import { describeMatches, emailOfPerson, findPeople } from '../../lib/notebook.ts'
import { type ContactRow, contactRow, type DealRow, dealRow, sortDeals } from '../../lib/records.ts'
import { loadServiceKey, NO_KEY_MESSAGE } from '../../lib/secrets.ts'

const params = {
  person: Arg.string('The person: a name, an email, or the path of their file'),
}

type Params = InferParams<typeof params>
type Result = {
  path: string
  name: string
  /** How the file found its contact: the id recorded in it, or its email */
  match: 'link' | 'email' | null
  contact: ContactRow | null
  deals: DealRow[]
  fetched?: string
  uploaded?: string
}

@AIChatTool({ needsApproval: false })
export default class HubSpotContactShowTask extends Command {
  static override description: CommandDescription = {
    name: 'hubspot:contact:show',
    description: 'Show what HubSpot holds for a person: the contact, its owner and its deals.',
    descriptionLong: [
      'Reads only. Finds the person file, then the contact it is linked to or',
      'the contact with its email, and lists the contact’s owner, lifecycle',
      'stage and deals. Nothing is written, here or in HubSpot.',
    ],
    usage: ['sky hubspot:contact:show "Jane Doe"'],
    params,
  }

  async run({ args, context }: CommandArgs<Params>): Promise<CommandResult<Result>> {
    const { output, secrets, config } = context
    const key = await loadServiceKey(secrets)
    if (!key) return CommandResult.fail(NO_KEY_MESSAGE)
    const client = new HubSpotClient(key, { signal: context.signal })

    const matches = await findPeople(context, args.person)
    if (matches.length === 0) return CommandResult.fail(`No person file matches "${args.person}".`)
    if (matches.length > 1) {
      return CommandResult.fail(`More than one person file matches "${args.person}":\n${describeMatches(matches, config.DIR_BASE as string)}\nPass the file path instead.`)
    }
    const { path: file, doc } = matches[0]
    const link = personLink(doc)
    const rel = path.relative(config.DIR_BASE as string, file)

    let contact: Contact | null = null
    let match: Result['match'] = null
    try {
      if (link.contact) {
        contact = await client.orNull(client.contact(link.contact))
        if (contact) match = 'link'
      }
      if (!contact) {
        const email = emailOfPerson(doc)
        if (email) contact = await client.contactByEmail(email)
        if (contact) match = 'email'
      }
      const row = contact ? await contactRow(client, contact) : null
      const deals = contact ? sortDeals(await Promise.all((await client.dealsOf('contacts', contact.id)).map((d) => dealRow(client, d)))) : []

      if (!row) output.log(`${doc.name} is not in HubSpot${emailOfPerson(doc) ? '' : ', and the file has no email to look them up by'}.`)
      else {
        output.log(`${row.name} — HubSpot contact ${row.id}${match === 'email' ? ' (matched by email, not linked yet)' : ''}`)
        for (const [label, value] of [['email', row.email], ['title', row.title], ['company', row.company], ['lifecycle', row.lifecycle], ['owner', row.owner], ['link', row.url]]) {
          if (value) output.log(`  ${label}: ${value}`)
        }
        for (const deal of deals) output.log(`  deal: ${deal.name} — ${deal.stage}`)
      }
      return CommandResult.success({
        path: rel,
        name: doc.name,
        match,
        contact: row,
        deals,
        ...(link.fetched ? { fetched: link.fetched } : {}),
        ...(link.uploaded ? { uploaded: link.uploaded } : {}),
      })
    } catch (error) {
      if (error instanceof HubSpotError) return CommandResult.fail(error.message)
      throw error
    }
  }
}
