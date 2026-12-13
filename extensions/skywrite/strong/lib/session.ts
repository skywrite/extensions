import { randomUUID } from 'node:crypto'
import * as path from 'node:path'
import type { CommandContext } from '@skywrite/commands'
import { withProcessLock } from '@skywrite/core/fs'
import { parseInstant } from '@skywrite/core/recap'
import { createSecret } from '@skywrite/core/secrets'
import { StrongApiError, StrongClient } from './api.ts'
import type { Feed, StrongSession } from './api.ts'
import { strongVerificationPage } from './verification.ts'

const CATEGORY = 'strong'
const KEY = 'session'
const REFRESH_SKEW_MS = 60_000

export const STRONG_SIGN_IN = 'sky strong:auth'

export class StrongSignInRequired extends Error {
  constructor(pending = false) {
    super(
      pending
        ? 'Strong still requires verification. Sky has no session for new workouts. Review the sign-in in Settings → Connections → Strong.'
        : 'Open Settings → Connections → Strong and connect your account to sync workouts.',
    )
  }
}

export type StrongVerification = { id: string; page: string; expiresAt?: number; savedAt?: number }

export type StrongConnection = {
  deviceId: string
  session?: StrongSession
  verification?: StrongVerification
  confirmed?: boolean
  refreshKey?: string
}

/** Strong rotates the refresh token. Keep its read, renewal and save in one process lock. */
export function withStrongLock<T>(context: CommandContext, run: () => Promise<T>): Promise<T> {
  return withProcessLock(path.join(context.config.DIR_STATE as string, 'strong', 'sync.lock'), run)
}

export async function readStrongConnection(context: CommandContext): Promise<StrongConnection | null> {
  const entry = await context.secrets.get(CATEGORY, KEY)
  if (entry?.type !== 'secret') return null

  try {
    const { deviceId, session, verification, confirmed, refreshKey } = JSON.parse(entry.val) as StrongConnection
    if (typeof deviceId !== 'string' || !deviceId) return null
    if (
      typeof session?.accessToken === 'string' &&
      session.accessToken &&
      typeof session.refreshToken === 'string' &&
      session.refreshToken &&
      typeof session.userId === 'string' &&
      session.userId &&
      Number.isFinite(session.expiresAt)
    )
      return {
        deviceId,
        session,
        ...(confirmed === true && { confirmed }),
        ...(typeof refreshKey === 'string' && refreshKey && { refreshKey }),
      }
    const page = strongVerificationPage(verification?.page)
    if (page && typeof verification?.id === 'string' && verification.id) {
      return {
        deviceId,
        verification: {
          id: verification.id,
          page,
          savedAt:
            typeof verification.savedAt === 'number' &&
            Number.isSafeInteger(verification.savedAt) &&
            verification.savedAt > 0 &&
            verification.savedAt <= context.systemNow.epochMilliseconds
              ? verification.savedAt
              : parseInstant(entry.updated)?.epochMilliseconds,
          ...(Number.isFinite(verification.expiresAt) && { expiresAt: verification.expiresAt }),
        },
      }
    }
    return { deviceId }
  } catch {
    return null
  }
}

export async function saveStrongConnection(context: CommandContext, connection: StrongConnection): Promise<void> {
  await context.secrets.set(CATEGORY, KEY, createSecret(JSON.stringify(connection)))
}

function authRejected(error: unknown): boolean {
  return error instanceof StrongApiError && (error.status === 401 || error.status === 403)
}

/** Called under withStrongLock for the lifetime of the sync. */
export async function openStrongFeed(context: CommandContext): Promise<(cursor: string) => Promise<Feed>> {
  const connection = await readStrongConnection(context)
  if (!connection?.session) throw new StrongSignInRequired(Boolean(connection?.verification))
  const client = new StrongClient(context.signal)
  let session = connection.session
  let refreshed = false

  const rejectSession = async (): Promise<never> => {
    await saveStrongConnection(context, { deviceId: connection.deviceId })
    throw new StrongSignInRequired()
  }

  const refresh = async () => {
    // A lost refresh response may already have consumed the token. Reuse its key on retry.
    if (!connection.refreshKey) {
      connection.refreshKey = randomUUID()
      await saveStrongConnection(context, connection)
    }
    const next = await client.refresh(session, connection.refreshKey).catch((error: unknown) => {
      if (authRejected(error) || (error instanceof StrongApiError && error.status === 400)) {
        return rejectSession()
      }
      throw error
    })
    connection.session = next
    delete connection.refreshKey
    await saveStrongConnection(context, connection)
    session = next
    refreshed = true
  }

  if (session.expiresAt - context.systemNow.epochMilliseconds <= REFRESH_SKEW_MS) await refresh()

  return async (cursor) => {
    for (;;) {
      try {
        const feed = await client.fetchFeed(session, cursor)
        if (!connection.confirmed) {
          connection.confirmed = true
          await saveStrongConnection(context, connection)
        }
        return feed
      } catch (error) {
        if (!authRejected(error)) throw error
        if (refreshed) return rejectSession()
        await refresh()
      }
    }
  }
}
