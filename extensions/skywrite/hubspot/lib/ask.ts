import { type CommandContext, CommandPlatform } from '@skywrite/commands'

/**
 * Whether to ask before a write: only when a person typed the command in a
 * terminal. A chat tool has had its approval, a web button its dialog, and
 * a composed run its parent's say — none of them asks twice.
 */
export function shouldAsk(context: CommandContext, yes: boolean | undefined): boolean {
  return context.platform === CommandPlatform.Console && context.compositionDepth === 0 && !yes
}
