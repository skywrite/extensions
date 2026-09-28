import * as path from 'node:path'
import { AIChatTool, Arg, Command, CommandResult, Flag } from '@skywrite/commands'
import type { CommandArgs, CommandDescription, InferParams } from '@skywrite/commands'
import { type Contact, HubSpotClient, HubSpotError } from '../../lib/client.ts'
import { applyContactToPerson, contactName, personLink } from '../../lib/mapping.ts'
import { PersonDocument } from '@skywrite/core/models'
import { describeMatches, emailOfPerson, findPeople, saveDocument, todayOf } from '../../lib/notebook.ts'
import { loadServiceKey, NO_KEY_MESSAGE } from '../../lib/secrets.ts'

const params = {
  person: Arg.string('The person: a name, an email, or the path of their file'),
  id: Flag.string('The HubSpot contact id, when the name finds more than one'),
}

type Params = InferParams<typeof params>
type Result = { path: string; contact: string; name: string; changes: string[] }

@AIChatTool()
export default class HubSpotContactFetchTask extends Command {
  static override description: CommandDescription = {
    name: 'hubspot:contact:fetch',
    description: 'Bring a HubSpot contact into a person file.',
    descriptionLong: [
      'Finds the person file, then the contact in HubSpot: by the id already',
      'linked, by the file’s email, or by name. Fills only fields the file',
      'leaves empty — email, title, organization — and records the contact id',
      'under hubspot: in the frontmatter, so later runs update the same link.',
      'A person with no file is not created here; sky person:new comes first.',
    ],
    usage: [
      'sky hubspot:contact:fetch "Jane Doe"',
      'sky hubspot:contact:fetch jane@atlas.example',
      'sky hubspot:contact:fetch "Jane Doe" --id 12345',
    ],
    params,
  }

  async run({ args, context }: CommandArgs<Params>): Promise<CommandResult<Result>> {
    const { output, secrets, config } = context
    const key = await loadServiceKey(secrets)
    if (!key) return CommandResult.fail(NO_KEY_MESSAGE)
    const client = new HubSpotClient(key, { signal: context.signal })

    const matches = await findPeople(context, args.person)
    if (matches.length === 0) {
      return CommandResult.fail(`No person file matches "${args.person}". Create one first: sky person:new "${args.person}"`)
    }
    if (matches.length > 1) {
      return CommandResult.fail(`More than one person file matches "${args.person}":\n${describeMatches(matches, config.DIR_BASE as string)}\nPass the file path instead.`)
    }
    const { path: file, doc } = matches[0]

    let contact: Contact | null = null
    try {
      const linked = personLink(doc).contact
      if (args.id) contact = await client.contact(args.id)
      else if (linked) contact = await client.contact(linked).catch((e) => (e instanceof HubSpotError && e.kind === 'not-found' ? null : Promise.reject(e)))
      if (!contact) {
        const email = emailOfPerson(doc)
        if (email) contact = await client.contactByEmail(email)
      }
      if (!contact) {
        const found = await client.contactsByName(doc.name)
        if (found.length === 1) contact = found[0]
        if (found.length > 1) {
          const lines = found.map((c) => `  --id ${c.id}  ${contactName(c)}  ${c.properties.email ?? ''}  ${c.properties.company ?? ''}`)
          return CommandResult.fail(`HubSpot has ${found.length} contacts named like ${doc.name}:\n${lines.join('\n')}\nRun again with one of the ids.`)
        }
      }
    } catch (error) {
      if (error instanceof HubSpotError) return CommandResult.fail(error.message)
      throw error
    }
    if (!contact) return CommandResult.fail(`HubSpot has no contact for ${doc.name}. Upload the file to create one: sky hubspot:contact:upload "${doc.name}"`)

    const today = todayOf(context)
    const changes = applyContactToPerson(doc, contact, today)
    const found = contact
    try {
      await saveDocument(context, file, PersonDocument.fromMarkdown, (fresh) => applyContactToPerson(fresh, found, today), today)
    } catch (error) {
      return CommandResult.fail((error as Error).message)
    }

    const rel = path.relative(config.DIR_BASE as string, file)
    output.log(`${contactName(contact)} — HubSpot contact ${contact.id} → ${rel}`)
    if (changes.length) for (const change of changes) output.log(`  ${change}`)
    else output.log('  nothing new to fill; the link and fetch date were refreshed')
    return CommandResult.success({ path: rel, contact: contact.id, name: contactName(contact), changes })
  }
}
