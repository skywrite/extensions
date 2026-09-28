import type { CommandContext } from '@skywrite/commands'

/** The one keychain entry: the service key made under Development › Keys › Service keys. */
export const HUBSPOT_SECRETS_CATEGORY = 'hubspot'
export const HUBSPOT_KEY_ENTRY = 'service-key'

type Secrets = CommandContext['secrets']

export async function loadServiceKey(secrets: Secrets): Promise<string | null> {
  const entry = await secrets.get(HUBSPOT_SECRETS_CATEGORY, HUBSPOT_KEY_ENTRY)
  if (!entry || entry.type !== 'secret') return null
  const key = entry.val.trim()
  return key || null
}

export async function deleteServiceKey(secrets: Secrets): Promise<void> {
  await secrets.delete(HUBSPOT_SECRETS_CATEGORY, HUBSPOT_KEY_ENTRY)
}

export const NO_KEY_MESSAGE =
  'No HubSpot key is stored. Add it under Settings › Connections › Keychain as hubspot / service-key, or run: sky secrets:set hubspot service-key'
