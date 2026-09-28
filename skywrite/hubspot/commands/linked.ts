import * as path from 'node:path'
import { AIChatTool, Command, CommandResult } from '@skywrite/commands'
import type { CommandArgs, CommandDescription } from '@skywrite/commands'
import { orgLink, personLink } from '../lib/mapping.ts'
import { allProfiles } from '../lib/notebook.ts'

export type LinkedRow = {
  type: 'person' | 'org'
  name: string
  /** Notebook-relative file */
  path: string
  /** The HubSpot contact or company id */
  id: string
  fetched?: string
  uploaded?: string
}

type Result = { rows: LinkedRow[]; people: number; orgs: number }

@AIChatTool({ needsApproval: false })
export default class HubSpotLinkedTask extends Command {
  static override description: CommandDescription = {
    name: 'hubspot:linked',
    description: 'List the people and organizations in the notebook that are linked to HubSpot.',
    descriptionLong: [
      'Reads every person and org file and lists the ones carrying a hubspot:',
      'link: the HubSpot id, and when it was last fetched or uploaded.',
      'Nothing is written, and HubSpot is not asked.',
    ],
    usage: ['sky hubspot:linked'],
  }

  async run({ context }: CommandArgs): Promise<CommandResult<Result>> {
    const { output, config } = context
    const base = config.DIR_BASE as string
    const rows: LinkedRow[] = []
    let people = 0
    let orgs = 0
    for (const profile of await allProfiles(context)) {
      if (profile.type === 'person') people += 1
      else orgs += 1
      const link = profile.type === 'person' ? personLink(profile.doc as never) : orgLink(profile.doc as never)
      const id = profile.type === 'person' ? (link as { contact?: string }).contact : (link as { company?: string }).company
      if (!id) continue
      rows.push({
        type: profile.type,
        name: (profile.doc.yaml['name'] as string | string[] | undefined)?.toString().split(',')[0] ?? path.basename(profile.path, '.md'),
        path: path.relative(base, profile.path),
        id,
        ...(link.fetched ? { fetched: link.fetched } : {}),
        ...(link.uploaded ? { uploaded: link.uploaded } : {}),
      })
    }
    rows.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name))
    if (rows.length === 0) output.log(`Nothing is linked to HubSpot yet, across ${people} people and ${orgs} organizations.`)
    else output.table(rows.map((r) => ({ [r.type]: r.name, hubspot: r.id, fetched: r.fetched ?? '', uploaded: r.uploaded ?? '', file: r.path })))
    return CommandResult.success({ rows, people, orgs })
  }
}
