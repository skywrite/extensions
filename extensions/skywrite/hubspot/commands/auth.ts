import { Command, CommandResult, Flag } from '@skywrite/commands'
import type { CommandArgs, CommandDescription, InferParams } from '@skywrite/commands'
import { createSecret } from '@skywrite/core/secrets'
import { checkScopes, HubSpotClient, HubSpotError, type ScopeCheck } from '../lib/client.ts'
import {
  deleteServiceKey,
  HUBSPOT_KEY_ENTRY,
  HUBSPOT_SECRETS_CATEGORY,
  loadServiceKey,
  NO_KEY_MESSAGE,
} from '../lib/secrets.ts'

const params = {
  key: Flag.string('Store a service key made in HubSpot under Development › Keys › Service keys'),
  remove: Flag.bool('Forget the stored key', { default: false }),
}

type Params = InferParams<typeof params>
type Result = { connected: boolean; keyTail?: string; checks?: Array<{ what: string; ok: boolean; scopes: string[] }>; missing?: string[] }

export default class HubSpotAuthTask extends Command {
  static override description: CommandDescription = {
    name: 'hubspot:auth',
    description: 'Check the HubSpot connection and the scopes its key carries.',
    descriptionLong: [
      'Reads the service key from the keychain (hubspot/service-key), asks',
      'HubSpot one harmless question per thing the extension does, and lists',
      'what the key may do and which scopes it still lacks. A missing scope',
      'is named before any real command runs into it.',
    ],
    usage: ['sky hubspot:auth', 'sky hubspot:auth --key pat-na1-…', 'sky hubspot:auth --remove'],
    params,
  }

  async run({ args, context }: CommandArgs<Params>): Promise<CommandResult<Result>> {
    const { output, secrets } = context

    if (args.remove) {
      await deleteServiceKey(secrets)
      output.log('Forgot the HubSpot key. The key itself lives on in HubSpot until it is rotated there.')
      return CommandResult.success({ connected: false })
    }

    if (args.key) {
      const key = args.key.trim()
      try {
        await new HubSpotClient(key, { signal: context.signal }).request('GET', '/crm/v3/objects/contacts?limit=1')
      } catch (error) {
        if (error instanceof HubSpotError) {
          return CommandResult.fail(error.kind === 'unauthorized' ? 'HubSpot did not accept that key.' : error.message)
        }
        throw error
      }
      await secrets.set(HUBSPOT_SECRETS_CATEGORY, HUBSPOT_KEY_ENTRY, createSecret(key, 'HubSpot service key'))
      output.log(`Stored the HubSpot key in the keychain (${HUBSPOT_SECRETS_CATEGORY}/${HUBSPOT_KEY_ENTRY}).`)
    }

    const key = args.key?.trim() || (await loadServiceKey(secrets))
    if (!key) {
      output.log(NO_KEY_MESSAGE)
      return CommandResult.success({ connected: false })
    }

    let checks: ScopeCheck[]
    try {
      checks = await checkScopes(new HubSpotClient(key, { signal: context.signal }))
    } catch (error) {
      if (error instanceof HubSpotError && error.kind === 'unauthorized') {
        output.log('HubSpot no longer accepts the stored key. Store a new one: sky hubspot:auth --key …')
        return CommandResult.success({ connected: false })
      }
      throw error
    }

    output.log(`Connected. The key ends in ${key.slice(-4)}.`)
    for (const check of checks) {
      output.log(`  ${check.ok ? '✓' : '✗'} ${check.what}${check.ok ? '' : ` — needs one of: ${check.scopes.join(', ')}`}`)
    }
    const missing = [...new Set(checks.filter((c) => !c.ok).flatMap((c) => c.scopes))]
    if (missing.length) output.log('\nAdd a scope from each ✗ line to the key in HubSpot, then run this again.')
    return CommandResult.success({ connected: true, keyTail: key.slice(-4), checks, missing })
  }
}
