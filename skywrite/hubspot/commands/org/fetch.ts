import * as path from 'node:path'
import { AIChatTool, Arg, Command, CommandResult, Flag } from '@skywrite/commands'
import type { CommandArgs, CommandDescription, InferParams } from '@skywrite/commands'
import { type Company, HubSpotClient, HubSpotError } from '../../lib/client.ts'
import { applyCompanyToOrg, orgLink } from '../../lib/mapping.ts'
import { OrganizationDocument } from '@skywrite/core/models'
import { describeMatches, findOrgs, hostOf, saveDocument, todayOf } from '../../lib/notebook.ts'
import { loadServiceKey, NO_KEY_MESSAGE } from '../../lib/secrets.ts'

const params = {
  org: Arg.string('The organization: its name, its domain, or the path of its file'),
  id: Flag.string('The HubSpot company id, when the name finds more than one'),
}

type Params = InferParams<typeof params>
type Result = { path: string; company: string; name: string; changes: string[] }

@AIChatTool()
export default class HubSpotOrgFetchTask extends Command {
  static override description: CommandDescription = {
    name: 'hubspot:org:fetch',
    description: 'Bring a HubSpot company into an organization file.',
    descriptionLong: [
      'Finds the org file, then the company in HubSpot: by the id already',
      'linked, by the file’s site domain, or by name. Fills the site when the',
      'file has none and records the company id under hubspot: in the',
      'frontmatter, so later runs update the same link.',
      'An organization with no file is not created here; sky org:new comes first.',
    ],
    usage: ['sky hubspot:org:fetch "Atlas Systems"', 'sky hubspot:org:fetch atlas.example', 'sky hubspot:org:fetch "Atlas Systems" --id 12345'],
    params,
  }

  async run({ args, context }: CommandArgs<Params>): Promise<CommandResult<Result>> {
    const { output, secrets, config } = context
    const key = await loadServiceKey(secrets)
    if (!key) return CommandResult.fail(NO_KEY_MESSAGE)
    const client = new HubSpotClient(key, { signal: context.signal })

    const matches = await findOrgs(context, args.org)
    if (matches.length === 0) return CommandResult.fail(`No organization file matches "${args.org}". Create one first: sky org:new "${args.org}"`)
    if (matches.length > 1) {
      return CommandResult.fail(`More than one organization file matches "${args.org}":\n${describeMatches(matches, config.DIR_BASE as string)}\nPass the file path instead.`)
    }
    const { path: file, doc } = matches[0]

    let company: Company | null = null
    try {
      const linked = orgLink(doc).company
      if (args.id) company = await client.company(args.id)
      else if (linked) company = await client.company(linked).catch((e) => (e instanceof HubSpotError && e.kind === 'not-found' ? null : Promise.reject(e)))
      if (!company) {
        const host = hostOf(doc.site)
        if (host) company = await client.companyByDomain(host)
      }
      if (!company) {
        const found = await client.companiesByName(doc.name)
        if (found.length === 1) company = found[0]
        if (found.length > 1) {
          const lines = found.map((c) => `  --id ${c.id}  ${c.properties.name ?? ''}  ${c.properties.domain ?? ''}`)
          return CommandResult.fail(`HubSpot has ${found.length} companies named like ${doc.name}:\n${lines.join('\n')}\nRun again with one of the ids.`)
        }
      }
    } catch (error) {
      if (error instanceof HubSpotError) return CommandResult.fail(error.message)
      throw error
    }
    if (!company) return CommandResult.fail(`HubSpot has no company for ${doc.name}. Upload the file to create one: sky hubspot:org:upload "${doc.name}"`)

    const today = todayOf(context)
    const changes = applyCompanyToOrg(doc, company, today)
    const found = company
    try {
      await saveDocument(context, file, OrganizationDocument.fromMarkdown, (fresh) => applyCompanyToOrg(fresh, found, today), today)
    } catch (error) {
      return CommandResult.fail((error as Error).message)
    }

    const rel = path.relative(config.DIR_BASE as string, file)
    const name = company.properties.name ?? `company ${company.id}`
    output.log(`${name} — HubSpot company ${company.id} → ${rel}`)
    if (changes.length) for (const change of changes) output.log(`  ${change}`)
    else output.log('  nothing new to fill; the link and fetch date were refreshed')
    return CommandResult.success({ path: rel, company: company.id, name, changes })
  }
}
