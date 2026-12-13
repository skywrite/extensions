// ── Strong API (unofficial) ─────────────────────────────────────────
//
// Strong has no official API. This targets the Strong 3 backend — a
// HAL-style JSON API with JWT auth — as reverse-engineered in
// tolik518/strong-api-workout-sync (active as of 2026). The old Parse
// backend (ws13.strongapp.co) was retired.
//
// The user collection is a Cosmos-style change feed: passing a
// `continuation` param (even empty) reads oldest-first from that
// cursor, and every response — including empty tail pages — carries a
// fresh cursor in _links.next. Persisting the tail cursor makes the
// next sync return only new/edited documents. Omitting `continuation`
// entirely flips to a newest-first head view with no pagination.
// Probed live 2026-08-16: no date-range params exist (ten spellings
// silently ignored).

import { parseInstant } from '@skywrite/core/recap'
import { confirmEmail, strongVerificationPage } from './verification.ts'

export const STRONG_BASE = 'https://back.strong.app'

const CLIENT_HEADERS = {
  'user-agent': 'Sky/0.1 (Strong workout sync)',
  'content-type': 'application/json',
  accept: 'application/json',
}

// The current workout endpoint caps each page at 200 documents.
const PAGE_LIMIT = 200
const MAX_PAGES = 125

export type Cell = { cellType: string; value?: string | null }
export type CellSet = { cells?: Cell[]; isCompleted?: boolean | null }
export type CellSetGroup = { cellSets?: CellSet[]; _links?: { measurement?: { href?: string } } }
export type WorkoutLog = {
  id: string
  logType: string
  name?: Record<string, string> | null
  startDate?: string | null
  endDate?: string | null
  timezoneId?: string | null
  _embedded?: { cellSetGroup?: CellSetGroup[] }
}

export type Feed = {
  logs: WorkoutLog[]
  /** Exercise id → name, from the measurement documents embedded alongside the logs. */
  measurements: Map<string, string>
  /** Tail cursor to persist — resuming from it returns only later changes. */
  cursor: string
}

export type StrongSession = {
  accessToken: string
  refreshToken: string
  userId: string
  expiresAt: number
}

type AuthResponse = {
  accessToken?: unknown
  refreshToken?: unknown
  userId?: unknown
  code?: unknown
  challenge?: unknown
  redirectUrl?: unknown
  expiresAt?: unknown
}

type FeedPage = {
  _embedded?: {
    measurement?: Array<{ id: string; name?: Record<string, string> | null }>
    log?: WorkoutLog[]
  }
  _links?: { next?: { href?: string } }
}

const USER_ID_CLAIM = 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/nameidentifier'

function sessionFrom(response: AuthResponse | null, current?: StrongSession): StrongSession {
  const accessToken = response?.accessToken
  // Strong can renew just the access token. A new sign-in still needs a complete token pair.
  const refreshToken = response?.refreshToken ?? current?.refreshToken
  if (typeof accessToken !== 'string' || typeof refreshToken !== 'string' || !refreshToken) {
    throw new Error('Strong returned an incomplete sign-in session.')
  }

  // Strong's token responses identify the account in the access token.
  // The token comes from Strong over HTTPS and is sent back only to Strong.
  const payload = accessToken.split('.')[1]
  let claims: Record<string, unknown>
  try {
    claims = JSON.parse(Buffer.from(payload ?? '', 'base64url').toString('utf8'))
  } catch {
    throw new Error('Strong returned an unreadable access token.')
  }
  const userId = claims?.[USER_ID_CLAIM] ?? response?.userId
  const expiresAt = typeof claims?.exp === 'number' ? claims.exp * 1000 : 0
  if (typeof userId !== 'string' || !userId || !Number.isFinite(expiresAt) || expiresAt <= 0) {
    throw new Error('Strong returned a session without an account or expiry.')
  }
  if ((response?.userId != null && response.userId !== userId) || (current && current.userId !== userId)) {
    throw new Error('Strong returned a session for a different account.')
  }
  return { accessToken, refreshToken, userId, expiresAt }
}

/** Names are localized objects like `{en: 'Squat (Barbell)'}` — take the first value. */
export const localized = (name: Record<string, string> | null | undefined): string =>
  name ? (Object.values(name)[0] ?? '') : ''

export class StrongApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

export class StrongVerificationRequired extends Error {
  constructor(
    readonly page: string,
    readonly expiresAt?: number,
  ) {
    super('Strong requires email verification before it grants workout access.')
  }
}

export class StrongClient {
  constructor(private readonly signal?: AbortSignal) {}

  async login(usernameOrEmail: string, password: string, deviceId: string): Promise<StrongSession> {
    const response = await this.request<AuthResponse>('POST', '/auth/login', {
      body: { usernameOrEmail, password, deviceId },
    })
    if (response?.code === 'MFA_REQUIRED') {
      const page = strongVerificationPage(response.redirectUrl, response.challenge)
      if (!page) throw new Error('Strong requested verification but returned an unrecognized verification address.')
      throw new StrongVerificationRequired(page, parseInstant(response.expiresAt)?.epochMilliseconds)
    }
    return sessionFrom(response)
  }

  async verify(page: string, code: string): Promise<StrongSession> {
    const body = await confirmEmail(page, code, this.signal)
    return sessionFrom(await this.request<AuthResponse>('POST', '/auth/mfa/verify', { body }))
  }

  async refresh(session: StrongSession, refreshKey: string): Promise<StrongSession> {
    const { accessToken, refreshToken } = session
    const response = await this.request<AuthResponse>('POST', '/auth/login/refresh', {
      body: { accessToken, refreshToken },
      refreshKey,
    })
    return sessionFrom(response, session)
  }

  /** Read the change feed from `cursor` ('' = from the beginning) until its tail. */
  async fetchFeed(session: StrongSession, cursor: string): Promise<Feed> {
    const logs: WorkoutLog[] = []
    const measurements = new Map<string, string>()
    let emptyPages = 0
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({ limit: String(PAGE_LIMIT), continuation: cursor })
      query.append('include', 'log')
      query.append('include', 'measurement')
      const res = await this.request<FeedPage>('GET', `/api/users/${encodeURIComponent(session.userId)}?${query}`, {
        accessToken: session.accessToken,
      })
      const pageMeasurements = res._embedded?.measurement ?? []
      for (const m of pageMeasurements) measurements.set(m.id, localized(m.name))
      const pageLogs: WorkoutLog[] = res._embedded?.log ?? []
      logs.push(...pageLogs)
      const nextHref: string | undefined = res._links?.next?.href
      const next = nextHref ? new URL(nextHref, STRONG_BASE).searchParams.get('continuation') : null
      if (!next) return { logs, measurements, cursor }
      cursor = next
      // The feed can serve an empty page mid-stream (changes we don't embed,
      // e.g. body measurements); only two in a row means we're at the tail.
      emptyPages = pageLogs.length === 0 && pageMeasurements.length === 0 ? emptyPages + 1 : 0
      if (emptyPages >= 2) return { logs, measurements, cursor }
    }
    throw new Error(`Strong feed exceeded ${MAX_PAGES} pages — aborting rather than looping`)
  }

  private async request<T>(
    method: string,
    pathname: string,
    { accessToken, body, refreshKey }: { accessToken?: string; body?: unknown; refreshKey?: string },
  ): Promise<T> {
    const headers: Record<string, string> = { ...CLIENT_HEADERS }
    if (accessToken) headers.authorization = `Bearer ${accessToken}`
    if (refreshKey) headers['Idempotency-Key'] = refreshKey
    const timeout = AbortSignal.timeout(30_000)
    const signal = this.signal ? AbortSignal.any([this.signal, timeout]) : timeout
    const operation = pathname.startsWith('/auth/') ? 'authentication' : 'workout sync'
    let response: Response
    try {
      response = await fetch(`${STRONG_BASE}${pathname}`, {
        method,
        headers,
        signal,
        redirect: 'error',
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    } catch {
      throw new Error(`Could not reach Strong for ${operation}.`)
    }

    const json: unknown = await response.json().catch(() => null)
    const verificationRequired =
      pathname === '/auth/login' && response.status === 403 && (json as AuthResponse | null)?.code === 'MFA_REQUIRED'
    if (!response.ok && !verificationRequired) {
      throw new StrongApiError(`Strong ${operation} failed (HTTP ${response.status}).`, response.status)
    }
    if (json === null) {
      throw new StrongApiError(`Strong returned an unreadable ${operation} response.`, response.status)
    }
    return json as T
  }
}
