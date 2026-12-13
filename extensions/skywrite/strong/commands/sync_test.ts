import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { CommandPlatform, type CommandArgs, type CommandContext } from '@skywrite/commands'
import { ZonedDateTime } from '@skywrite/core/dates'
import { createLogin, createSecret, TestSecretsProvider } from '@skywrite/core/secrets'
import { connectionView } from '../lib/connection.ts'
import { readStrongConnection, saveStrongConnection } from '../lib/session.ts'
import DataStrongAuthTask from './auth.ts'
import DataStrongSyncTask from './sync.ts'

const NOW = new ZonedDateTime('2026-03-12 08:00', 'UTC')
const LATER = new ZonedDateTime('2026-03-12 09:00', 'UTC')
const USER = 'atlas'

function accessToken(expiresAt: number): string {
  const claims = Buffer.from(
    JSON.stringify({
      'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/nameidentifier': USER,
      exp: expiresAt / 1000,
    }),
  ).toString('base64url')
  return `fixture.${claims}.fixture`
}

function contextFor(root: string, secrets: CommandContext['secrets'], systemNow = NOW): CommandContext {
  return {
    platform: CommandPlatform.Server,
    config: { DIR_STATE: path.join(root, 'state'), DIR_DATA: path.join(root, 'data') },
    output: { log: () => {} },
    secrets,
    systemNow,
  } as unknown as CommandContext
}

function runSync(context: CommandContext) {
  return new DataStrongSyncTask().run({ args: { full: false }, context } as CommandArgs<{ full: boolean }>)
}

function runAuth(context: CommandContext, args: Record<string, string | boolean> = {}) {
  return new DataStrongAuthTask().run({ args, context } as Parameters<DataStrongAuthTask['run']>[0])
}

function mockFetch(handler: (...args: Parameters<typeof fetch>) => Promise<Response>) {
  return spyOn(globalThis, 'fetch').mockImplementation(Object.assign(handler, { preconnect: fetch.preconnect }))
}

test('Strong reuses and rotates a session after a direct authenticated sign-in', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'strong-session-test-'))
  const secrets = new TestSecretsProvider({
    'strong/main': createLogin({ user: 'jane@example.com', pass: 'fixture-password' }),
  })
  const initial = { accessToken: accessToken(NOW.epochMilliseconds + 300_000), refreshToken: 'fixture-first' }
  const rotated = { accessToken: accessToken(LATER.epochMilliseconds + 300_000), refreshToken: 'fixture-rotated' }
  const requests: { route: string; body: unknown; bearer: string | null }[] = []
  const network = mockFetch(async (input, init) => {
    const route = new URL(String(input)).pathname
    requests.push({
      route,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      bearer: new Headers(init?.headers).get('authorization'),
    })
    if (route === '/auth/login') return Response.json(initial)
    if (route === '/auth/login/refresh') return Response.json(rotated)
    return Response.json({ _embedded: { log: [] } })
  })
  try {
    const firstContext = contextFor(root, secrets)
    const signIn = await runAuth(firstContext)
    expect(signIn.ok).toBe(true)
    expect((await connectionView(firstContext)).state).toBe('connected')
    expect((await runAuth(firstContext)).ok).toBe(true)
    expect((await runAuth(firstContext, { finish: 'previous-attempt', appOpened: true })).ok).toBe(true)

    const laterContext = contextFor(root, secrets, LATER)
    const results = await Promise.all([runSync(laterContext), runSync(laterContext)])
    expect(results.map((result) => result.status)).toEqual(['success', 'success'])
    const stored = await readStrongConnection(laterContext)
    expect(stored?.session).toMatchObject({ ...rotated, userId: USER })
    expect(requests).toEqual([
      {
        route: '/auth/login',
        body: { usernameOrEmail: 'jane@example.com', password: 'fixture-password', deviceId: stored?.deviceId },
        bearer: null,
      },
      { route: '/api/users/atlas', body: null, bearer: `Bearer ${initial.accessToken}` },
      { route: '/api/users/atlas', body: null, bearer: `Bearer ${initial.accessToken}` },
      { route: '/api/users/atlas', body: null, bearer: `Bearer ${initial.accessToken}` },
      { route: '/auth/login/refresh', body: initial, bearer: null },
      { route: '/api/users/atlas', body: null, bearer: `Bearer ${rotated.accessToken}` },
      { route: '/api/users/atlas', body: null, bearer: `Bearer ${rotated.accessToken}` },
    ])
    const state = await readFile(path.join(root, 'data', 'strong', 'sync-state.json'), 'utf8')
    expect(JSON.parse(state)).toEqual({ schema: 1, continuation: '', measurements: {} })
  } finally {
    network.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test('Strong sync asks for sign-in when the session is missing or revoked', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'strong-reconnect-test-'))
  const secrets = new TestSecretsProvider()
  const context = contextFor(root, secrets)
  const routes: string[] = []
  const network = mockFetch(async (input) => {
    routes.push(new URL(String(input)).pathname)
    return Response.json({}, { status: 401 })
  })
  try {
    expect((await runSync(context)).message).toContain('connect your account')
    expect(routes).toEqual([])
    await saveStrongConnection(context, {
      deviceId: 'atlas-device',
      session: {
        accessToken: accessToken(NOW.epochMilliseconds + 300_000),
        refreshToken: 'fixture-revoked',
        userId: USER,
        expiresAt: NOW.epochMilliseconds + 300_000,
      },
    })
    expect((await runSync(context)).message).toContain('connect your account')
    expect(routes).toEqual(['/api/users/atlas', '/auth/login/refresh'])
    expect(await readStrongConnection(context)).toEqual({ deviceId: 'atlas-device' })
    expect((await connectionView(context)).state).toBe('disconnected')
  } finally {
    network.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test('a renewal keeps the existing refresh token and refuses conflicting account information', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'strong-access-renewal-'))
  const context = contextFor(root, new TestSecretsProvider())
  const routes: string[] = []
  const renewedAccess = accessToken(LATER.epochMilliseconds)
  const network = mockFetch(async (input, init) => {
    const route = new URL(String(input)).pathname
    routes.push(route)
    if (route === '/auth/login/refresh') {
      if (routes.length === 1) return Response.json({ accessToken: renewedAccess })
      if (routes.length === 4) return Response.json({ accessToken: renewedAccess, userId: 'different-account' })
      const missingAccount = Buffer.from(JSON.stringify({ exp: LATER.epochMilliseconds / 1000 + 300 })).toString(
        'base64url',
      )
      return Response.json({ accessToken: `fixture.${missingAccount}.fixture` })
    }
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${renewedAccess}`)
    return Response.json({ _embedded: { log: [] } })
  })
  try {
    await saveStrongConnection(context, {
      deviceId: 'atlas-device',
      session: {
        accessToken: accessToken(NOW.epochMilliseconds),
        refreshToken: 'fixture-current',
        userId: USER,
        expiresAt: NOW.epochMilliseconds,
      },
    })
    expect((await runSync(context)).ok).toBe(true)
    expect((await runSync(context)).ok).toBe(true)
    expect(routes).toEqual(['/auth/login/refresh', '/api/users/atlas', '/api/users/atlas'])
    expect((await readStrongConnection(context))?.session).toEqual({
      accessToken: renewedAccess,
      refreshToken: 'fixture-current',
      userId: USER,
      expiresAt: LATER.epochMilliseconds,
    })
    const later = contextFor(root, context.secrets, LATER)
    const before = await readStrongConnection(later)
    expect((await runSync(later)).message).toContain('different account')
    expect((await runSync(later)).message).toContain('without an account')
    expect((await readStrongConnection(later))?.session).toEqual(before?.session)
    expect(routes.at(-1)).toBe('/auth/login/refresh')
  } finally {
    network.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test('Strong refuses an unexpected verification site without following it', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'strong-app-verification-test-'))
  const secrets = new TestSecretsProvider({
    'strong/main': createLogin({ user: 'jane@example.com', pass: 'fixture-password' }),
  })
  const context = contextFor(root, secrets)
  const routes: string[] = []
  const network = mockFetch(async (input) => {
    routes.push(new URL(String(input)).pathname)
    return Response.json({ code: 'MFA_REQUIRED', redirectUrl: 'https://example.com/verification' }, { status: 403 })
  })
  try {
    const answer = await runAuth(context)
    expect(answer.status).toBe('error')
    expect(answer.message).toContain('unrecognized verification address')
    expect(routes).toEqual(['/auth/login'])
    expect((await readStrongConnection(context))?.session).toBeUndefined()
  } finally {
    network.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test('an accepted password login on a known device syncs sets and reuses the session on a second read', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'strong-verified-sync-'))
  const secrets = new TestSecretsProvider()
  const context = contextFor(root, secrets)
  const routes: string[] = []
  const access = accessToken(NOW.epochMilliseconds + 300_000)
  const network = mockFetch(async (input, init) => {
    const url = new URL(String(input))
    routes.push(url.pathname)
    expect(url.origin).toBe('https://back.strong.app')
    if (url.pathname === '/auth/login') {
      expect(JSON.parse(String(init?.body)).deviceId).toBe('atlas-device')
      return Response.json({ accessToken: access, refreshToken: 'fixture-verified' })
    }
    expect(url.pathname).toBe('/api/users/atlas')
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${access}`)
    return Response.json({
      _embedded: {
        measurement: [{ id: 'exercise-1', name: { en: 'Barbell Squat' } }],
        log: [
          {
            id: 'workout-1',
            logType: 'WORKOUT',
            name: { en: 'Atlas lifting' },
            startDate: '2026-03-12T07:15:00Z',
            _embedded: {
              cellSetGroup: [
                {
                  _links: { measurement: { href: '/measurements/exercise-1' } },
                  cellSets: [
                    {
                      isCompleted: true,
                      cells: [
                        { cellType: 'REPS', value: '5' },
                        { cellType: 'BARBELL_WEIGHT', value: '60' },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
    })
  })
  try {
    expect((await runAuth(context)).data).toEqual({ needsLogin: true })
    expect(routes).toEqual([])
    await saveStrongConnection(context, { deviceId: 'atlas-device' })
    const result = await runAuth(context, { username: 'jane@example.com', password: 'fixture' })
    expect(result.data).toMatchObject({ workouts: 1, sets: 1 })
    expect(await connectionView(context)).toEqual({ state: 'connected' })
    expect((await runSync(contextFor(root, secrets))).ok).toBe(true)
    expect(routes).toEqual(['/auth/login', '/api/users/atlas', '/api/users/atlas'])
    const csv = await readFile(path.join(root, 'data', 'strong', 'workouts.csv'), 'utf8')
    expect(csv.match(/Barbell Squat/g)).toHaveLength(1)
  } finally {
    network.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test('verification stays pending until Strong grants access, including across restarts and stale tabs', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'strong-incomplete-sign-in-'))
  const secrets = new TestSecretsProvider({
    'strong/main': createLogin({ user: 'jane@example.com', pass: 'fixture-password' }),
  })
  const context = contextFor(root, secrets)
  let logins = 0
  const network = mockFetch(async (input) => {
    expect(new URL(String(input)).pathname).toBe('/auth/login')
    logins++
    return Response.json(
      { code: 'MFA_REQUIRED', redirectUrl: 'https://auth.strongapp.com/auth/mfa/atlas-example' },
      { status: 403 },
    )
  })
  try {
    expect((await runAuth(context, { finish: 'expired-attempt', appOpened: true })).message).toContain(
      'no saved Strong session',
    )
    expect((await runAuth(context, { retryLogin: '' })).ok).toBe(false)
    expect((await runAuth(context, { appOpened: true })).ok).toBe(false)
    expect(logins).toBe(0)
    const required = await runAuth(context)
    const first = (await connectionView(context)).verification!
    expect(first.requestedAt).toBe('2026-03-12 08:00')
    expect(required.data).toEqual({ verification: first })
    expect((await runAuth(context)).data).toEqual(required.data)
    expect((await runAuth(context, { finish: 'stale-tab' })).data).toEqual(required.data)
    expect((await runAuth(context, { retryLogin: 'stale-tab' })).data).toEqual(required.data)
    const restarted = contextFor(root, secrets)
    expect((await runSync(restarted)).message).toContain('Strong still requires verification')
    expect((await readStrongConnection(context))?.session).toBeUndefined()
    expect((await runAuth(context, { finish: first.id })).ok).toBe(false)
    expect((await runAuth(context, { finish: first.id, appOpened: true })).data).toEqual({ verification: first })
    expect((await connectionView(restarted)).state).toBe('verification')
    expect((await runAuth(context, { finish: first.id, renew: first.id })).ok).toBe(false)
    expect(logins).toBe(1)
    const checks = await Promise.all([
      runAuth(context, { retryLogin: first.id }),
      runAuth(restarted, { retryLogin: first.id }),
      runAuth(restarted, { retryLogin: first.id, renew: first.id }),
    ])
    for (const result of checks) {
      expect(result.ok).toBe(false)
      expect(result.data).toEqual(required.data)
    }
    expect((await connectionView(restarted)).verification).toEqual(first)
    expect((await runSync(context)).ok).toBe(false)
    expect(logins).toBe(1)
    expect((await readStrongConnection(restarted))?.session).toBeUndefined()
  } finally {
    network.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test('an older paused sign-in can be resumed until expiry without a password retry', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'strong-paused-'))
  const secrets = new TestSecretsProvider({
    'strong/main': createLogin({ user: 'jane@example.com', pass: 'fixture' }),
  })
  const context = contextFor(root, secrets)
  const network = mockFetch(async () => Response.json({}, { status: 500 }))
  try {
    const previous = {
      id: 'previous',
      stopped: true as const,
      savedAt: NOW.epochMilliseconds,
      page: 'https://auth.strongapp.com/auth/mfa/atlas',
      expiresAt: NOW.epochMilliseconds + 60_000,
    }
    await saveStrongConnection(context, { deviceId: 'atlas-device', verification: previous })
    const later = contextFor(root, secrets, LATER)
    for (const current of [context, later]) {
      const paused =
        current === context
          ? { id: 'previous', requestedAt: '2026-03-12 08:00' }
          : { id: 'previous', expired: true as const }
      expect((await connectionView(current)).verification).toEqual(paused)
      expect((await runAuth(current)).data).toEqual({ verification: paused })
      expect((await runAuth(current, { retryLogin: previous.id })).data).toEqual({ verification: paused })
      expect((await runAuth(current, { finish: previous.id, appOpened: true })).ok).toBe(false)
      expect((await runSync(current)).ok).toBe(false)
    }
    expect(network).not.toHaveBeenCalled()
  } finally {
    network.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test('a fresh sign-in can use the same device when Strong accepts the login', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'strong-earlier-sign-in-'))
  const previous = createSecret(
    JSON.stringify({
      deviceId: 'atlas-device',
      verification: { id: 'previous', page: 'https://auth.strongapp.com/auth/mfa/atlas' },
    }),
  )
  const secrets = new TestSecretsProvider({
    'strong/session': { ...previous, updated: '2026-03-09T08:00:00Z' },
    'strong/main': createLogin({ user: 'jane@example.com', pass: 'fixture' }),
  })
  const context = contextFor(root, secrets)
  const routes: string[] = []
  const network = mockFetch(async (input, init) => {
    const route = new URL(String(input)).pathname
    routes.push(route)
    if (route === '/auth/login') {
      expect(JSON.parse(String(init?.body)).deviceId).toBe('atlas-device')
      return Response.json({ accessToken: accessToken(LATER.epochMilliseconds), refreshToken: 'fixture-first' })
    }
    expect(route).toBe('/api/users/atlas')
    return Response.json({ _embedded: { log: [] } })
  })
  try {
    expect((await connectionView(context)).verification).toEqual({
      id: 'previous',
      earlier: true,
      requestedAt: '2026-03-09 08:00',
    })
    expect((await runSync(context)).ok).toBe(false)
    expect((await runAuth(context)).ok).toBe(false)
    expect(routes).toEqual([])
    expect((await runAuth(context, { retryLogin: 'previous' })).ok).toBe(false)
    expect(routes).toEqual([])
    expect((await runAuth(context, { renew: 'previous' })).ok).toBe(true)
    expect(await connectionView(context)).toEqual({ state: 'connected' })
    expect((await runSync(contextFor(root, secrets))).ok).toBe(true)
    expect(routes).toEqual(['/auth/login', '/api/users/atlas', '/api/users/atlas'])
  } finally {
    network.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test('a missing email can be requested once across tabs and the new page survives a restart', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'strong-missing-email-'))
  const secrets = new TestSecretsProvider({
    'strong/main': createLogin({ user: 'jane@example.com', pass: 'fixture' }),
  })
  const devices: string[] = []
  const network = mockFetch(async (input, init) => {
    expect(new URL(String(input)).pathname).toBe('/auth/login')
    devices.push(JSON.parse(String(init?.body)).deviceId)
    return Response.json(
      {
        code: 'MFA_REQUIRED',
        redirectUrl: 'https://auth.strongapp.com/auth/mfa/atlas-' + devices.length,
      },
      { status: 403 },
    )
  })
  try {
    const original = contextFor(root, secrets)
    await runAuth(original)
    const first = (await connectionView(original)).verification!
    const later = contextFor(root, secrets, LATER)
    expect((await connectionView(later)).verification).toEqual(first)
    expect(devices).toHaveLength(1)
    const results = await Promise.all([runAuth(later, { renew: first.id }), runAuth(later, { renew: first.id })])
    const current = (await connectionView(contextFor(root, secrets, LATER))).verification!
    expect(current.requestedAt).toBe('2026-03-12 09:00')
    expect(current).not.toHaveProperty('page')
    expect((await readStrongConnection(later))?.verification?.page).toContain('/atlas-2')
    expect(current.id).not.toBe(first.id)
    for (const result of results) expect(result.data).toEqual({ verification: current })
    expect((await runSync(later)).ok).toBe(false)
    expect(devices).toEqual([devices[0], devices[0]])
  } finally {
    network.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test('an expired Strong verification loses its link and waits for an explicit renewal', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'strong-expiration-'))
  const secrets = new TestSecretsProvider({
    'strong/main': createLogin({ user: 'jane@example.com', pass: 'fixture-password' }),
  })
  const devices: string[] = []
  const network = mockFetch(async (input, init) => {
    expect(new URL(String(input)).pathname).toBe('/auth/login')
    devices.push(JSON.parse(String(init?.body)).deviceId)
    return Response.json(
      {
        code: 'MFA_REQUIRED',
        redirectUrl: 'https://auth.strongapp.com/auth/mfa/atlas-' + devices.length,
        expiresAt: devices.length === 1 ? '2026-03-12T08:10:00Z' : '2026-03-12T09:10:00Z',
      },
      { status: 403 },
    )
  })
  try {
    const start = contextFor(root, secrets)
    await runAuth(start)
    const first = (await connectionView(start)).verification!
    expect(first).not.toHaveProperty('page')
    const later = contextFor(root, secrets, LATER)
    const expired = { id: first.id, expired: true } as const
    expect((await connectionView(later)).verification).toEqual(expired)
    expect((await runAuth(later)).data).toEqual({ verification: expired })
    expect((await runAuth(later, { verificationId: first.id, code: '012345' })).message).toContain('expired')
    expect((await runSync(later)).ok).toBe(false)
    expect(devices).toHaveLength(1)
    await runAuth(later, { renew: first.id })
    const next = (await connectionView(later)).verification!
    expect(next.id).not.toBe(first.id)
    expect((await readStrongConnection(later))?.verification?.page).toContain('/atlas-2')
    expect((await runAuth(later, { renew: first.id })).data).toEqual({ verification: next })
    expect(devices).toEqual([devices[0], devices[0]])
  } finally {
    network.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test('a lost refresh response reuses its idempotency key across sync attempts', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'strong-refresh-retry-'))
  const context = contextFor(root, new TestSecretsProvider())
  const keys: (string | null)[] = []
  const network = mockFetch(async (input, init) => {
    const route = new URL(String(input)).pathname
    if (route === '/auth/login/refresh') {
      keys.push(new Headers(init?.headers).get('Idempotency-Key'))
      if (keys.length === 1) throw new Error('connection lost')
      return Response.json({ accessToken: accessToken(LATER.epochMilliseconds), refreshToken: 'fixture-next' })
    }
    expect(route).toBe('/api/users/atlas')
    return Response.json({ _embedded: { log: [] } })
  })
  try {
    await saveStrongConnection(context, {
      deviceId: 'atlas-device',
      session: {
        accessToken: accessToken(NOW.epochMilliseconds),
        refreshToken: 'fixture-first',
        userId: USER,
        expiresAt: NOW.epochMilliseconds,
      },
    })
    expect((await runSync(context)).ok).toBe(false)
    expect((await runSync(context)).ok).toBe(true)
    expect(keys).toHaveLength(2)
    expect(keys[0]).toBeTruthy()
    expect(keys[1]).toBe(keys[0])
    expect((await readStrongConnection(context))?.refreshKey).toBeUndefined()
  } finally {
    network.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

const emailForm = (id = 'atlas-challenge') =>
  new Response(
    '<form method="post"><input name="Code">' +
      '<input value="' +
      id +
      '" type="hidden" name="ChallengeId">' +
      '<input type="hidden" name="RedirectUrl" value="strongapp&#58;//mfa-redirect">' +
      '<input name="__RequestVerificationToken" value="fixture&#x2B;field&amp;more" type="hidden"></form>',
    { headers: { 'set-cookie': 'form=fixture-cookie; Secure; HttpOnly; Path=/' } },
  )
const emailChallenge = () =>
  Response.json(
    {
      code: 'MFA_REQUIRED',
      challenge: 'atlas-challenge',
      redirectUrl: 'https://auth.strongapp.com/auth/mfa/atlas-challenge',
      expiresAt: '2026-03-12T08:10:00Z',
    },
    { status: 403 },
  )

test('email verification finishes the same login and immediately syncs, even across a restart', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'strong-email-'))
  const secrets = new TestSecretsProvider()
  const context = contextFor(root, secrets)
  const routes: string[] = []
  const session = { accessToken: accessToken(LATER.epochMilliseconds), refreshToken: 'fixture-refresh' }
  const network = mockFetch(async (input, init) => {
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    routes.push((init?.method ?? 'GET') + ' ' + url.pathname)
    if (url.origin === 'https://auth.strongapp.com') {
      expect(url.pathname).toBe('/auth/mfa/atlas-challenge')
      expect(url.searchParams.get('redirectUrl')).toBe('strongapp://mfa-redirect')
      expect(init?.redirect).toBe('manual')
      expect(headers.has('authorization')).toBe(false)
      if (init?.method !== 'POST') {
        expect(headers.has('cookie')).toBe(false)
        return emailForm()
      }
      expect(headers.get('cookie')).toBe('form=fixture-cookie')
      expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
        Code: '012345',
        ChallengeId: 'atlas-challenge',
        RedirectUrl: 'strongapp://mfa-redirect',
        __RequestVerificationToken: 'fixture+field&more',
      })
      return new Response(
        '<button data-redirect="strongapp://mfa-redirect?challenge=atlas-challenge&amp;token=fixture%2Bproof">Return</button>',
      )
    }
    expect(url.origin).toBe('https://back.strong.app')
    expect(headers.has('cookie')).toBe(false)
    if (url.pathname === '/auth/login') return emailChallenge()
    if (url.pathname === '/auth/mfa/verify') {
      expect(JSON.parse(String(init?.body))).toEqual({ challenge: 'atlas-challenge', token: 'fixture+proof' })
      return Response.json(session)
    }
    expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken)
    return Response.json({
      _embedded: {
        log: [
          {
            id: 'fixture-log',
            logType: 'WORKOUT',
            startDate: '2026-03-12T07:15:00Z',
            _embedded: {
              cellSetGroup: [{ cellSets: [{ isCompleted: true, cells: [{ cellType: 'REPS', value: '5' }] }] }],
            },
          },
        ],
      },
    })
  })
  try {
    const started = await runAuth(context, { username: 'jane@example.com', password: 'fixture-password' })
    const pending = (await connectionView(context)).verification!
    expect(started.data).toEqual({ verification: pending })
    expect(JSON.stringify(started)).not.toContain('atlas-challenge')
    const device = (await readStrongConnection(context))?.deviceId
    const submission = { verificationId: pending.id, code: '012345' }
    const results = await Promise.all([runAuth(contextFor(root, secrets), submission), runAuth(context, submission)])
    expect(results.filter((it) => it.ok)).toHaveLength(1)
    expect(results.find((it) => it.ok)?.data).toMatchObject({ workouts: 1, sets: 1 })
    expect(await connectionView(context)).toEqual({ state: 'connected' })
    const stored = await readStrongConnection(context)
    expect(stored).toMatchObject({ deviceId: device, confirmed: true, session })
    expect(stored?.verification).toBeUndefined()
    expect((await runSync(contextFor(root, secrets))).ok).toBe(true)
    for (const value of ['fixture-cookie', '012345', 'atlas-challenge', 'fixture+proof', 'fixture+field']) {
      expect(JSON.stringify([started, results, stored])).not.toContain(value)
    }
    expect(routes).toEqual([
      'POST /auth/login',
      'GET /auth/mfa/atlas-challenge',
      'POST /auth/mfa/atlas-challenge',
      'POST /auth/mfa/verify',
      'GET /api/users/atlas',
      'GET /api/users/atlas',
    ])
  } finally {
    network.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test('bad, stale and mismatched submissions cannot start a login or expose a verification response', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'strong-email-invalid-'))
  const context = contextFor(
    root,
    new TestSecretsProvider({
      'strong/main': createLogin({ user: 'jane@example.com', pass: 'fixture' }),
    }),
  )
  let formId = 'other'
  let answer = () => new Response('fixture-response')
  const routes: string[] = []
  const network = mockFetch(async (input, init) => {
    const url = new URL(String(input))
    routes.push(url.pathname)
    if (url.pathname === '/auth/login') return emailChallenge()
    if (url.pathname === '/auth/mfa/verify') return Response.json({ error: 'fixture-response' }, { status: 403 })
    if (init?.method === 'POST') return answer()
    return emailForm(formId)
  })
  try {
    const code = '012345'
    expect((await runAuth(context, { code })).ok).toBe(false)
    expect(routes).toEqual([])
    await runAuth(context)
    const before = await connectionView(context)
    const verificationId = before.verification!.id
    const args = { verificationId, code }
    const invalid: Record<string, string>[] = [
      { verificationId },
      { code },
      { ...args, verificationId: 'stale' },
      { ...args, code: '12345' },
      { ...args, code: 'X23456' },
      { ...args, renew: verificationId },
      { ...args, username: 'jane@example.com' },
    ]
    for (const input of invalid) expect((await runAuth(context, input)).ok).toBe(false)
    const terminal = contextFor(root, context.secrets)
    Object.assign(terminal, { platform: CommandPlatform.Console })
    expect((await runAuth(terminal, args)).ok).toBe(false)
    expect(routes).toEqual(['/auth/login'])
    expect((await runAuth(context, args)).message).toContain('different')
    expect(routes).toHaveLength(2)
    formId = 'atlas-challenge'
    for (const response of [
      () => new Response('fixture-response 012345'),
      () => new Response('fixture-response', { status: 429 }),
      () => new Response('', { status: 302, headers: { location: 'https://example.com/' } }),
      () =>
        new Response(
          '<span data-redirect="strongapp://mfa-redirect?challenge=wrong&amp;token=fixture-response"></span>',
        ),
      () => new Response('<span data-redirect="strongapp://mfa-redirect?token=abc&amp;token=fixture-response"></span>'),
      () => {
        throw new Error('fixture-response')
      },
    ]) {
      answer = response
      const failure = await runAuth(context, args)
      expect(failure.ok).toBe(false)
      expect(failure.data).toEqual({ verification: before.verification })
      expect(JSON.stringify(failure)).not.toMatch(/fixture-response|012345|atlas-challenge/)
    }
    expect(routes.slice(1).every((path) => path === '/auth/mfa/atlas-challenge')).toBe(true)
    answer = () =>
      new Response(null, {
        status: 303,
        headers: { location: 'strongapp://mfa-redirect?challenge=atlas-challenge&token=fixture-response' },
      })
    const denied = await runAuth(context, args)
    expect(denied.ok).toBe(false)
    expect(denied.message).toContain('new code')
    expect(JSON.stringify(denied)).not.toContain('fixture-response')
    expect(routes.at(-1)).toBe('/auth/mfa/verify')
    expect(await connectionView(context)).toEqual(before)
    expect((await readStrongConnection(context))?.session).toBeUndefined()
  } finally {
    network.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})
