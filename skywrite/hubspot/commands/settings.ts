import { Command, CommandResult, Flag } from '@skywrite/commands'
import type { CommandArgs, CommandDescription, InferParams } from '@skywrite/commands'
import { type HubSpotSettings, loadSettings, saveSettings, UPLOAD_CHOICES, type UploadChoice } from '../lib/settings.ts'

const params = {
  upload: Flag.string(`What a meeting update sends: ${UPLOAD_CHOICES.map((c) => `"${c}"`).join(' or ')}`),
}

type Params = InferParams<typeof params>
type Result = { settings: HubSpotSettings; choices: { upload: readonly string[] } }

export default class HubSpotSettingsTask extends Command {
  static override description: CommandDescription = {
    name: 'hubspot:settings',
    description: 'Show or change the HubSpot extension’s settings.',
    usage: ['sky hubspot:settings', 'sky hubspot:settings --upload "Full notes"'],
    params,
  }

  async run({ args, context }: CommandArgs<Params>): Promise<CommandResult<Result>> {
    const { output } = context
    const settings = await loadSettings(context)
    if (args.upload !== undefined) {
      const choice = UPLOAD_CHOICES.find((c) => c.toLowerCase() === args.upload?.trim().toLowerCase())
      if (!choice) return CommandResult.fail(`--upload takes ${UPLOAD_CHOICES.map((c) => `"${c}"`).join(' or ')}.`)
      settings.upload = choice as UploadChoice
      await saveSettings(context, settings)
      output.log('Saved.')
    }
    output.log(`What a meeting update sends: ${settings.upload}`)
    return CommandResult.success({ settings, choices: { upload: UPLOAD_CHOICES } })
  }
}
