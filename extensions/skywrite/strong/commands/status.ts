import { Command, CommandResult } from '@skywrite/commands'
import type { CommandArgs, CommandDescription } from '@skywrite/commands'
import { connectionView, type StrongConnectionView } from '../lib/connection.ts'

export default class StrongStatusTask extends Command {
  static override description: CommandDescription = {
    name: 'strong:status',
    description: 'Check the saved Strong session and imported workouts',
    usage: ['sky strong:status'],
    params: {},
  }

  async run({ context }: CommandArgs): Promise<CommandResult<StrongConnectionView>> {
    const view = await connectionView(context)
    context.output.log(`Strong live connection is ${view.state}.`)
    if (view.export) context.output.log(`Imported ${view.export.workouts} workouts on ${view.export.importedOn}.`)
    return CommandResult.success(view)
  }
}
