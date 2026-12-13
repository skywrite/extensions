import { Command, CommandResult, Flag } from '@skywrite/commands'
import type { CommandArgs, CommandDescription, InferParams } from '@skywrite/commands'
import { connectStrong } from '../lib/connection.ts'
import { STRONG_SIGN_IN } from '../lib/session.ts'
import StrongSyncTask from './sync.ts'

const params = {
  username: Flag.string('Strong login entered in Settings', { optional: true, hidden: true }),
  password: Flag.string('Strong password entered in Settings', { optional: true, hidden: true }),
  verificationId: Flag.string('Sign-in shown in Strong settings', { optional: true, hidden: true }),
  code: Flag.string('Email code entered in Strong settings', { optional: true, hidden: true }),
  finish: Flag.string('Check workout access using the saved session', { optional: true, hidden: true }),
  retryLogin: Flag.string('Read-only check from an older Strong settings page', { optional: true, hidden: true }),
  appOpened: Flag.bool('Compatibility with older Strong settings pages', { default: false, hidden: true }),
  renew: Flag.string('Request a new code for the sign-in shown in Settings', { optional: true, hidden: true }),
}

export default class StrongAuthTask extends Command {
  static override description: CommandDescription = {
    name: 'strong:auth',
    description: 'Connect Strong and sync workouts using the saved session',
    usage: [STRONG_SIGN_IN],
    params,
  }

  async run(command: CommandArgs<InferParams<typeof params>>) {
    try {
      const signedIn = await connectStrong(command.context, command.args)
      if (!signedIn.ok) return signedIn
      // Sync owns the same lock as sign-in. Release it before fetching workouts.
      return await new StrongSyncTask().run({ ...command, args: { full: false } })
    } catch (error) {
      return CommandResult.error(error as Error)
    }
  }
}
