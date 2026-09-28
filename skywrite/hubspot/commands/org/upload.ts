import * as path from 'node:path'
import { AIChatTool, Arg, Command, CommandResult, Flag } from '@skywrite/commands'
import type { CommandArgs, CommandDescription, InferParams } from '@skywrite/commands'
import { type Company, HubSpotClient, HubSpotError } from '../../lib/client.ts'
import { companyFromOrg, orgLink, setLink } from '../../lib/mapping.ts'
import { OrganizationDocument } from '@skywrite/core/models'
import { describeMatches, findOrgs, saveDocument, todayOf } from '../../lib/notebook.ts'
import { shouldAsk } from '../../lib/ask.ts'
import { loadServiceKey, NO_KEY_MESSAGE } from '../../lib/secrets.ts'

const params = {
  org: Arg.string('The organization: its name, its domain, or the path of its file'),
  yes: Flag.bool('Create a new company without asking first', { default: false }),
}

type Params = InferParams<typeof params>
type Result = { path: string; company: string; created: boolean; sent: Record<string, string> }

@AIChatTool({ needsApproval: true })
export default class HubSpotOrgUploadTask extends Command {
  static override description: CommandDescription = {
    name: 'hubspot:org:upload',
    description: 'Send an organization file to HubSpot as a company.',
    descriptionLong: [
      'Sends what the file holds — name, domain, site — to the company it is',
      'linked to, or to the company with the same domain, or as a new company',
      'when HubSpot has neither. Creating a company asks first in the terminal',
      'unless --yes is given. The company id is recorded under hubspot: in',
      'the frontmatter.',
    ],
    usage: ['sky hubspot:org:upload "Atlas Systems"', 'sky hubspot:org:upload orgs/atlas-systems.md --yes'],
    params,
  }

  async run({ args, context }: CommandArgs<Params>): Promise<CommandResult<Result>> {
    const { output, secrets, config, prompt } = context
    const key = await loadServiceKey(secrets)
    if (!key) return CommandResult.fail(NO_KEY_MESSAGE)
    const client = new HubSpotClient(key, { signal: context.signal })

    const matches = await findOrgs(context, args.org)
    if (matches.length === 0) return CommandResult.fail(`No organization file matches "${args.org}".`)
    if (matches.length > 1) {
      return CommandResult.fail(`More than one organization file matches "${args.org}":\n${describeMatches(matches, config.DIR_BASE as string)}\nPass the file path instead.`)
    }
    const { path: file, doc } = matches[0]

    const sent = companyFromOrg(doc)
    if (!sent.name) return CommandResult.fail('The organization file has no name.')

    let company: Company | null = null
    let created = false
    try {
      const linked = orgLink(doc).company
      if (linked) company = await client.updateCompany(linked, sent).catch((e) => (e instanceof HubSpotError && e.kind === 'not-found' ? null : Promise.reject(e)))
      if (!company && sent.domain) {
        const existing = await client.companyByDomain(sent.domain)
        if (existing) company = await client.updateCompany(existing.id, sent)
      }
      if (!company) {
        const namesakes = await client.companiesByName(sent.name)
        if (namesakes.length === 1 && !sent.domain) company = await client.updateCompany(namesakes[0].id, sent)
        if (namesakes.length > 1 && !sent.domain) {
          const lines = namesakes.map((c) => `  ${c.id}  ${c.properties.name ?? ''}  ${c.properties.domain ?? ''}`)
          return CommandResult.fail(`HubSpot has ${namesakes.length} companies named like ${sent.name} and the file has no site to tell them apart:\n${lines.join('\n')}\nAdd the site to the file, then run again.`)
        }
      }
      if (!company) {
        if (shouldAsk(context, args.yes)) {
          const ok = await prompt.confirm({ message: `Create ${sent.name}${sent.domain ? ` (${sent.domain})` : ''} in HubSpot?`, initial: true })
          if (!ok) return CommandResult.fail('Not created.')
        }
        company = await client.createCompany(sent)
        created = true
      }
    } catch (error) {
      if (error instanceof HubSpotError) return CommandResult.fail(error.message)
      throw error
    }

    const today = todayOf(context)
    const link = { company: company.id, uploaded: today }
    try {
      await saveDocument(context, file, OrganizationDocument.fromMarkdown, (fresh) => setLink(fresh, link), today)
    } catch (error) {
      return CommandResult.fail(`Sent to HubSpot, but the file could not be marked: ${(error as Error).message}`)
    }

    const rel = path.relative(config.DIR_BASE as string, file)
    output.log(`${created ? 'Created' : 'Updated'} HubSpot company ${company.id} (${company.properties.name ?? sent.name}) from ${rel}`)
    for (const [field, value] of Object.entries(sent)) output.log(`  ${field}: ${value}`)
    return CommandResult.success({ path: rel, company: company.id, created, sent })
  }
}
