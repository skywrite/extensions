/**
 * The extension's settings: a small JSON file in Sky's state folder, under
 * the extension's own name. Missing file, missing field, or a value that is
 * not on the list all read as the default. The settings page writes it.
 */

import * as path from 'node:path'
import type { CommandContext } from '@skywrite/commands'
import { exists, outputFile, readTextFile } from '@skywrite/core/fs'

export const UPLOAD_CHOICES = ['Summary and next steps', 'Full notes'] as const
export type UploadChoice = (typeof UPLOAD_CHOICES)[number]

export interface HubSpotSettings {
  /** What a meeting update sends to HubSpot */
  upload: UploadChoice
}

export const DEFAULT_SETTINGS: HubSpotSettings = { upload: 'Summary and next steps' }

export function settingsFile(context: CommandContext): string {
  return path.join(context.config.DIR_STATE as string, 'extensions', 'hubspot', 'settings.json')
}

export async function loadSettings(context: CommandContext): Promise<HubSpotSettings> {
  const file = settingsFile(context)
  if (!(await exists(file))) return { ...DEFAULT_SETTINGS }
  try {
    const raw = JSON.parse(await readTextFile(file)) as Partial<HubSpotSettings>
    const upload = UPLOAD_CHOICES.includes(raw.upload as UploadChoice) ? (raw.upload as UploadChoice) : DEFAULT_SETTINGS.upload
    return { upload }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

export async function saveSettings(context: CommandContext, settings: HubSpotSettings): Promise<void> {
  await outputFile(settingsFile(context), JSON.stringify(settings, null, 2) + '\n')
}
