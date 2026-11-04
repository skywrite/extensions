import * as path from 'node:path'
import { AIChatTool, Arg, Command, CommandResult, Flag } from '@skywrite/commands'
import type { CommandArgs, CommandDescription, InferParams } from '@skywrite/commands'
import { type Contact, HubSpotClient, HubSpotError } from '../../lib/client.ts'
import { contactFromPerson, contactName, personLink, setLink } from '../../lib/mapping.ts'
import { PersonDocument } from '@skywrite/core/models'
import { describeMatches, findPeople, saveDocument, todayOf } from '../../lib/notebook.ts'
import { shouldAsk } from '../../lib/ask.ts'
import { loadServiceKey, NO_KEY_MESSAGE } from '../../lib/secrets.ts'

const params = {
  person: Arg.string('The person: a name, an email, or the path of their file'),
  yes: Flag.bool('Create a new contact without asking first', { default: false }),
}

type Params = InferParams<typeof params>
type Result = { path: string; contact: string; created: boolean; sent: Record<string, string> }

@AIChatTool({ needsApproval: true })
export default class HubSpotContactUploadTask extends Command {
  static override description: CommandDescription = {
    name: 'hubspot:contact:upload',
    description: 'Send a person file to HubSpot as a contact.',
    descriptionLong: [
      'Sends what the file holds — name, email, title, organization — to the',
      'contact it is linked to, or to the contact with the same email, or as',
      'a new contact when HubSpot has neither. The file needs an email, since',
      'HubSpot tells contacts apart by it. Creating a contact asks first in',
      'the terminal unless --yes is given. The contact id is recorded under',
      'hubspot: in the frontmatter.',
    ],
    usage: ['sky hubspot:contact:upload "Jane Doe"', 'sky hubspot:contact:upload people/2026/ja/Jane-Doe.md --yes'],
    params,
  }

  async run({ args, context }: CommandArgs<Params>): Promise<CommandResult<Result>> {
    const { output, secrets, config, prompt } = context
    const key = await loadServiceKey(secrets)
    if (!key) return CommandResult.fail(NO_KEY_MESSAGE)
    const client = new HubSpotClient(key, { signal: context.signal })

    const matches = await findPeople(context, args.person)
    if (matches.length === 0) return CommandResult.fail(`No person file matches "${args.person}".`)
    if (matches.length > 1) {
      return CommandResult.fail(`More than one person file matches "${args.person}":\n${describeMatches(matches, config.DIR_BASE as string)}\nPass the file path instead.`)
    }
    const { path: file, doc } = matches[0]

    const sent = contactFromPerson(doc)
    if (!sent.email) return CommandResult.fail(`${doc.name} has no email in the file. HubSpot tells contacts apart by email, so add one first.`)

    let contact: Contact | null = null
    let created = false
    try {
      const linked = personLink(doc).contact
      if (linked) contact = await client.updateContact(linked, sent).catch((e) => (e instanceof HubSpotError && e.kind === 'not-found' ? null : Promise.reject(e)))
      if (!contact) {
        const existing = await client.contactByEmail(sent.email)
        if (existing) contact = await client.updateContact(existing.id, sent)
      }
      if (!contact) {
        if (shouldAsk(context, args.yes)) {
          const ok = await prompt.confirm({ message: `Create ${doc.name} <${sent.email}> in HubSpot?`, initial: true })
          if (!ok) return CommandResult.fail('Not created.')
        }
        contact = await client.createContact(sent)
        created = true
      }
    } catch (error) {
      if (error instanceof HubSpotError) return CommandResult.fail(error.message)
      throw error
    }

    const today = todayOf(context)
    const link = { contact: contact.id, uploaded: today }
    try {
      await saveDocument(context, file, PersonDocument.fromMarkdown, (fresh) => setLink(fresh, link), today)
    } catch (error) {
      return CommandResult.fail(`Sent to HubSpot, but the file could not be marked: ${(error as Error).message}`)
    }

    const rel = path.relative(config.DIR_BASE as string, file)
    output.log(`${created ? 'Created' : 'Updated'} HubSpot contact ${contact.id} (${contactName(contact)}) from ${rel}`)
    for (const [field, value] of Object.entries(sent)) output.log(`  ${field}: ${value}`)
    return CommandResult.success({ path: rel, contact: contact.id, created, sent })
  }
}
