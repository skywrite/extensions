import * as path from 'node:path'
import { AIChatTool, Arg, Command, CommandResult } from '@skywrite/commands'
import type { CommandArgs, CommandDescription, InferParams } from '@skywrite/commands'
import { type Company, HubSpotClient, HubSpotError } from '../../lib/client.ts'
import { orgLink } from '../../lib/mapping.ts'
import { describeMatches, findOrgs, hostOf } from '../../lib/notebook.ts'
import { type CompanyRow, companyRow, type DealRow, dealRow, sortDeals } from '../../lib/records.ts'
import { loadServiceKey, NO_KEY_MESSAGE } from '../../lib/secrets.ts'

const params = {
  org: Arg.string('The organization: its name, its domain, or the path of its file'),
}

type Params = InferParams<typeof params>
type Result = {
  path: string
  name: string
  /** How the file found its company: the id recorded in it, or its site's domain */
  match: 'link' | 'domain' | null
  company: CompanyRow | null
  deals: DealRow[]
  fetched?: string
  uploaded?: string
}

@AIChatTool({ needsApproval: false })
export default class HubSpotOrgShowTask extends Command {
  static override description: CommandDescription = {
    name: 'hubspot:org:show',
    description: 'Show what HubSpot holds for an organization: the company, its owner and its deals.',
    descriptionLong: [
      'Reads only. Finds the org file, then the company it is linked to or the',
      'company with its site’s domain, and lists the owner and every deal with',
      'its stage. Nothing is written, here or in HubSpot.',
    ],
    usage: ['sky hubspot:org:show "Atlas Systems"'],
    params,
  }

  async run({ args, context }: CommandArgs<Params>): Promise<CommandResult<Result>> {
    const { output, secrets, config } = context
    const key = await loadServiceKey(secrets)
    if (!key) return CommandResult.fail(NO_KEY_MESSAGE)
    const client = new HubSpotClient(key, { signal: context.signal })

    const matches = await findOrgs(context, args.org)
    if (matches.length === 0) return CommandResult.fail(`No organization file matches "${args.org}".`)
    if (matches.length > 1) {
      return CommandResult.fail(`More than one organization file matches "${args.org}":\n${describeMatches(matches, config.DIR_BASE as string)}\nPass the file path instead.`)
    }
    const { path: file, doc } = matches[0]
    const link = orgLink(doc)
    const rel = path.relative(config.DIR_BASE as string, file)

    let company: Company | null = null
    let match: Result['match'] = null
    try {
      if (link.company) {
        company = await client.orNull(client.company(link.company))
        if (company) match = 'link'
      }
      if (!company) {
        const host = hostOf(doc.site)
        if (host) company = await client.companyByDomain(host)
        if (company) match = 'domain'
      }
      const row = company ? await companyRow(client, company) : null
      const deals = company ? sortDeals(await Promise.all((await client.dealsOf('companies', company.id)).map((d) => dealRow(client, d)))) : []

      if (!row) output.log(`${doc.name} is not in HubSpot${hostOf(doc.site) ? '' : ', and the file has no site to look it up by'}.`)
      else {
        output.log(`${row.name} — HubSpot company ${row.id}${match === 'domain' ? ' (matched by domain, not linked yet)' : ''}`)
        for (const [label, value] of [['domain', row.domain], ['industry', row.industry], ['lifecycle', row.lifecycle], ['owner', row.owner], ['link', row.url]]) {
          if (value) output.log(`  ${label}: ${value}`)
        }
        for (const deal of deals) output.log(`  deal: ${deal.name} — ${deal.stage}`)
      }
      return CommandResult.success({
        path: rel,
        name: doc.name,
        match,
        company: row,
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
