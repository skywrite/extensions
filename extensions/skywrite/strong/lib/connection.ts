import { randomBytes, randomUUID } from 'node:crypto'
import { CommandPlatform, CommandResult } from '@skywrite/commands'
import type { CommandContext } from '@skywrite/commands'
import { Instant } from '@skywrite/core/dates'
import { createLogin } from '@skywrite/core/secrets'
import { StrongApiError, StrongClient, StrongVerificationRequired } from './api.ts'
import { readStrongConnection, saveStrongConnection, withStrongLock, type StrongVerification } from './session.ts'
import { VerificationError } from './verification.ts'
import { exportSummary, readStrongExport, type StrongExportSummary } from './workoutExport.ts'

type VerificationView = {
  id: string
  expired?: true
  earlier?: true
  requestedAt?: string
}

function verificationView(request: StrongVerification, clock: CommandContext['systemNow']): VerificationView {
  const now = clock.epochMilliseconds
  if (request.expiresAt !== undefined && request.expiresAt <= now) return { id: request.id, expired: true }
  const requestedAt =
    request.savedAt === undefined
      ? undefined
      : Instant.fromEpochMilliseconds(request.savedAt)
          .toZonedDateTimeISO(clock.timezone)
          .toPlainDateTime()
          .toString({ smallestUnit: 'minute' })
          .replace('T', ' ')
  // Older installations didn't record an expiry. Flag old requests without guessing when Strong invalidated a code.
  if (request.expiresAt === undefined && request.savedAt !== undefined && now - request.savedAt >= 86_400_000)
    return { id: request.id, earlier: true, requestedAt }
  return {
    id: request.id,
    requestedAt,
  }
}

export type StrongConnectionView = {
  state: 'disconnected' | 'verification' | 'authorized' | 'connected' | 'unavailable'
  verification?: VerificationView
  export?: StrongExportSummary
}

type AuthInput = {
  username?: string
  password?: string
  verificationId?: string
  code?: string
  finish?: string
  appOpened?: boolean
  retryLogin?: string
  renew?: string
}
type AuthAction = { verification?: VerificationView; needsLogin?: boolean }

export async function connectionView(context: CommandContext): Promise<StrongConnectionView> {
  const [stored, snapshot] = await Promise.all([
    readStrongConnection(context).catch(() => undefined),
    readStrongExport(context),
  ])
  const view: StrongConnectionView = { state: 'disconnected' }
  if (stored === undefined) view.state = 'unavailable'
  if (stored?.session) view.state = stored.confirmed ? 'connected' : 'authorized'
  if (stored?.verification) {
    view.state = 'verification'
    view.verification = verificationView(stored.verification, context.systemNow)
  }
  if (snapshot) view.export = exportSummary(snapshot)
  return view
}

const VERIFY_IN_SETTINGS = 'Enter the code from Strong’s latest email in Settings → Connections → Strong.'
const NO_WORKOUT_SESSION = 'Sky has no saved Strong session to read your workouts.'
const ENDED = 'This sign-in has ended. Choose Connect to Strong to start again.'

export async function connectStrong(context: CommandContext, input: AuthInput): Promise<CommandResult<AuthAction>> {
  return withStrongLock(context, async () => {
    const stored = await readStrongConnection(context)
    const verifying = input.code !== undefined || input.verificationId !== undefined
    if (stored?.session) return verifying ? CommandResult.fail('Strong is already signed in.') : CommandResult.success()

    const pending = stored?.verification && verificationView(stored.verification, context.systemNow)
    // An old tab may send a password retry after "Return to Strong". This action never verifies a login.
    if (input.appOpened || input.finish !== undefined || input.retryLogin !== undefined) {
      return pending
        ? CommandResult.fail(VERIFY_IN_SETTINGS, { verification: pending })
        : CommandResult.fail(NO_WORKOUT_SESSION)
    }
    if (verifying) {
      // A submitted code must never fall through to a password login, even after a restart or a second tab.
      if (!stored?.verification || !pending) return CommandResult.fail(ENDED)
      const fail = (message: string) => CommandResult.fail(message, { verification: pending })
      if (
        context.platform !== CommandPlatform.Server ||
        input.renew !== undefined ||
        input.username !== undefined ||
        input.password !== undefined
      )
        return fail(VERIFY_IN_SETTINGS)
      if (input.verificationId !== pending.id)
        return fail('This sign-in was replaced. Enter the code from the latest Strong email.')
      if (pending.expired || pending.earlier) return fail('This Strong sign-in expired. Request a new code.')
      if (typeof input.code !== 'string' || !/^\d{6}$/.test(input.code))
        return fail('Enter the six digits from the latest Strong email.')

      const client = new StrongClient(context.signal)
      let session
      try {
        session = await client.verify(stored.verification.page, input.code)
      } catch (error) {
        if (error instanceof StrongApiError) {
          if (error.status === 429) return fail('Strong has limited sign-in attempts. Wait before trying again.')
          return fail('Strong could not finish sign-in. Request a new code and try again.')
        }
        return fail(
          error instanceof VerificationError
            ? error.message
            : 'Strong could not complete verification. Check the connection and try again.',
        )
      }
      await saveStrongConnection(context, { deviceId: stored.deviceId, session })
      return CommandResult.success()
    }

    if (pending && input.renew !== pending.id) {
      // A second tab or a repeated click must reuse the active challenge.
      return CommandResult.fail(VERIFY_IN_SETTINGS, { verification: pending })
    }
    if (input.renew !== undefined && !pending) return CommandResult.fail(ENDED)

    const username = input.username?.trim()
    if ((input.username !== undefined || input.password !== undefined) && (!username || !input.password)) {
      return CommandResult.fail('Enter your Strong email or username and password.', { needsLogin: true })
    }
    const supplied = username && input.password ? createLogin({ user: username, pass: input.password }) : undefined
    const login = supplied ?? (await context.secrets.get('strong', 'main'))
    if (!login || login.type !== 'login' || !login.user || !login.pass) {
      // Free the pending attempt so Settings can show the login form when the saved login was removed.
      if (pending && stored) await saveStrongConnection(context, { deviceId: stored.deviceId })
      return CommandResult.fail('Enter your Strong login in Settings → Connections → Strong.', { needsLogin: true })
    }

    const deviceId = stored?.deviceId ?? randomBytes(6).toString('hex')
    if (!stored) await saveStrongConnection(context, { deviceId })
    const client = new StrongClient(context.signal)
    try {
      const session = await client.login(login.user, login.pass, deviceId)
      if (supplied) await context.secrets.set('strong', 'main', supplied)
      await saveStrongConnection(context, { deviceId, session })
      return CommandResult.success()
    } catch (error) {
      if (error instanceof StrongVerificationRequired) {
        if (supplied) await context.secrets.set('strong', 'main', supplied)
        const verification: StrongVerification = {
          id: randomUUID(),
          page: error.page,
          savedAt: context.systemNow.epochMilliseconds,
          expiresAt: error.expiresAt,
        }
        await saveStrongConnection(context, { deviceId, verification })
        return CommandResult.fail(VERIFY_IN_SETTINGS, {
          verification: verificationView(verification, context.systemNow),
        })
      }
      if (error instanceof StrongApiError && (error.status === 401 || error.status === 403)) {
        if (pending) await saveStrongConnection(context, { deviceId })
        return CommandResult.fail('Strong rejected the login. Check your Strong email and password.', {
          needsLogin: true,
        })
      }
      throw error
    }
  })
}
