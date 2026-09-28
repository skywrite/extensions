import * as path from 'node:path'
import { Arg, Command, CommandResult } from '@skywrite/commands'
import type { CommandArgs, CommandDescription, InferParams } from '@skywrite/commands'
import { meetingLink, readMeetingFile } from '../../lib/meeting.ts'

const params = {
  meeting: Arg.string('The meeting file: its path, from the notebook folder or absolute'),
}

type Params = InferParams<typeof params>
type Result = { path: string; sent: boolean; meeting?: string; deal?: string; updated?: string }

export default class HubSpotMeetingStatusTask extends Command {
  static override description: CommandDescription = {
    name: 'hubspot:meeting:status',
    description: 'Whether a meeting file has been sent to HubSpot, from the file alone.',
    descriptionLong: [
      'Reads the hubspot: link a deal update records in the file: the HubSpot',
      'meeting it made, the deal, and when. HubSpot is not asked.',
    ],
    usage: ['sky hubspot:meeting:status <meeting file>'],
    params,
  }

  async run({ args, context }: CommandArgs<Params>): Promise<CommandResult<Result>> {
    const found = await readMeetingFile(context, args.meeting)
    if (!found) return CommandResult.fail(`No meeting file at ${args.meeting}.`)
    const link = meetingLink(found.doc)
    const rel = path.relative(context.config.DIR_BASE as string, found.path)
    if (!link.meeting) {
      context.output.log(`${rel}: not sent to HubSpot.`)
      return CommandResult.success({ path: rel, sent: false })
    }
    context.output.log(`${rel}: sent to HubSpot as meeting ${link.meeting}${link.updated ? ` on ${link.updated}` : ''}.`)
    return CommandResult.success({
      path: rel,
      sent: true,
      meeting: link.meeting,
      ...(link.deal ? { deal: link.deal } : {}),
      ...(link.updated ? { updated: link.updated } : {}),
    })
  }
}
