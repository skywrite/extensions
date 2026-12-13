// The verification page is part of Sky's own password sign-in. Keep it in Keychain.
// Settings receives only the local attempt ID and never supplies a URL or a return link.
const AUTH_ORIGIN = 'https://auth.strongapp.com'
const RETURN_TO = 'strongapp://mfa-redirect'

export function strongVerificationPage(address: unknown, challenge?: unknown): string | undefined {
  if (address == null && typeof challenge === 'string' && /^[\w-]+$/.test(challenge))
    address = AUTH_ORIGIN + '/auth/mfa/' + challenge
  if (typeof address !== 'string' || !URL.canParse(address)) return
  const url = new URL(address)
  const id = /^\/auth\/mfa\/([\w-]+)\/?$/.exec(url.pathname)?.[1]
  if (
    !id ||
    (challenge != null && challenge !== id) ||
    url.origin !== AUTH_ORIGIN ||
    url.username ||
    url.password ||
    url.hash ||
    url.searchParams.getAll('redirectUrl').some((value) => value !== RETURN_TO)
  )
    return
  url.searchParams.set('redirectUrl', RETURN_TO)
  return url.href
}

export class VerificationError extends Error {}

const EXPIRED = 'This Strong sign-in is no longer available. Request a new code.'
const MISMATCH = 'Strong returned a different sign-in. Request a new code in Sky.'
const REJECTED = 'Strong didn’t accept this code. Check the latest email or request a new code.'

// Bun's HTMLRewriter exposes the source spelling of attribute values.
// Decode the form's encoded punctuation once, leaving URL escapes to URLSearchParams.
function attribute(value: string | null): string {
  return (value ?? '').replace(/&(?:amp|quot|apos|lt|gt|#(?:\d+|x[\da-f]+));/gi, (entity) => {
    const named: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' }
    if (entity[1] !== '#') return named[entity.slice(1, -1).toLowerCase()] ?? entity
    const number = Number(entity.slice(2, -1).replace(/^x/i, '0x'))
    return number > 0 && number <= 0x10ffff ? String.fromCodePoint(number) : entity
  })
}

async function pageRequest(page: string, options: RequestInit) {
  try {
    const response = await fetch(page, { ...options, redirect: 'manual', cache: 'no-store' })
    return { response, html: await response.text() }
  } catch {
    // Network exceptions can include the request URL.
    throw new VerificationError('Could not reach Strong for verification. Check your connection and try again.')
  }
}

function checkStatus(response: Response) {
  if (response.status === 429)
    throw new VerificationError('Strong has limited sign-in attempts. Wait before trying again.')
  if (response.status === 404 || response.status === 410) throw new VerificationError(EXPIRED)
  if (response.status >= 500) throw new VerificationError('Strong verification is unavailable. Try again later.')
}

/** Finish only the challenge Strong issued for this sign-in, in a single in-memory form session. */
export async function confirmEmail(page: string, code: string, signal?: AbortSignal) {
  if (strongVerificationPage(page) !== page) throw new VerificationError(MISMATCH)
  const challenge = new URL(page).pathname.split('/')[3]
  const timeout = AbortSignal.timeout(30_000)
  const options = { signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
  const form = await pageRequest(page, options)
  checkStatus(form.response)
  if (!form.response.ok) throw new VerificationError(EXPIRED)

  const fields = new URLSearchParams()
  new HTMLRewriter()
    .on('input[name]', {
      element(input) {
        const name = input.getAttribute('name')
        if (name === 'ChallengeId' || name === 'RedirectUrl' || name === '__RequestVerificationToken')
          fields.append(name, attribute(input.getAttribute('value')))
      },
    })
    .transform(form.html)
  if (!fields.get('__RequestVerificationToken') || !fields.get('ChallengeId')) throw new VerificationError(EXPIRED)
  if (fields.size !== 3 || fields.get('ChallengeId') !== challenge || fields.get('RedirectUrl') !== RETURN_TO)
    throw new VerificationError(MISMATCH)
  fields.set('Code', code)

  // Carry cookies only from this GET to the POST at the identical HTTPS address.
  const cookie = form.response.headers
    .getSetCookie()
    .map((line) => line.split(';', 1)[0])
    .join('; ')
  const result = await pageRequest(page, {
    ...options,
    method: 'POST',
    headers: { origin: AUTH_ORIGIN, ...(cookie && { cookie }) },
    body: fields,
  })
  checkStatus(result.response)
  let destination: string | null = null
  if ([302, 303].includes(result.response.status)) destination = result.response.headers.get('location')
  else if (result.response.ok) {
    new HTMLRewriter()
      .on('[data-redirect]', {
        element(node) {
          destination ||= attribute(node.getAttribute('data-redirect'))
        },
      })
      .transform(result.html)
  }
  if (!destination) throw new VerificationError(REJECTED)
  // Read the result of this submission only. Never navigate, execute scripts or accept a pasted redirect.
  if (!destination.startsWith(RETURN_TO + '?') || !URL.canParse(destination)) throw new VerificationError(MISMATCH)
  const url = new URL(destination)
  const tokens = url.searchParams.getAll('token')
  const ids = url.searchParams.getAll('challenge')
  if (url.hash || tokens.length !== 1 || !tokens[0] || ids.length > 1 || (ids.length && ids[0] !== challenge))
    throw new VerificationError(MISMATCH)
  return { challenge, token: tokens[0] }
}
