import { Button, Group, PasswordInput, Stack, TextInput } from '@mantine/core'
import type { Run, SettingsKit } from '@skywrite/core/extensions'
import { useRef, useState } from 'react'
import type { StrongConnectionView } from '../lib/connection.ts'

const labels = {
  disconnected: 'Ready to connect',
  verification: 'Check your email',
  authorized: 'Signed in · awaiting first sync',
  connected: 'Connected to Strong',
  unavailable: 'Keychain unavailable',
}

export function StrongAccount({
  view,
  run,
  ui,
  onChange,
}: {
  view: StrongConnectionView | null
  run: Run
  ui: SettingsKit
  onChange: (view: StrongConnectionView) => void
}) {
  const { Block, Row } = ui
  const [busy, setBusy] = useState(false)
  const [needsLogin, setNeedsLogin] = useState(false)
  const [problem, setProblem] = useState('')
  const [notice, setNotice] = useState('')
  const inFlight = useRef(false)
  const pending = view?.verification
  const hasSession = view?.state === 'connected' || view?.state === 'authorized'
  const showLogin = needsLogin && view?.state === 'disconnected'

  const runAction = async (command: 'strong:auth' | 'strong:sync', input: Record<string, string | boolean> = {}) => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setNotice('')
    setProblem('')
    try {
      const result = await run(command, input)
      setNeedsLogin(Boolean(result.data?.needsLogin))
      if (result.data?.verification) {
        onChange({ ...view, state: 'verification', verification: result.data.verification })
        if (input.code !== undefined) setProblem(result.message ?? 'Check the latest code and try again.')
        return
      }
      if (result.status === 'success') {
        const { workouts, sets } = result.data
        setNotice(
          workouts
            ? `Synced ${workouts} ${workouts === 1 ? 'workout' : 'workouts'} and ${sets} ${sets === 1 ? 'set' : 'sets'}.`
            : 'Workout history is up to date.',
        )
      } else {
        setProblem(result.message ?? 'Sky could not connect to Strong. Try again.')
      }
      const status = await run('strong:status')
      if (status.status === 'success' && status.data) onChange(status.data as StrongConnectionView)
    } catch {
      setProblem('Sky could not check the Strong connection. Try again.')
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  const restart = pending?.expired || pending?.earlier
  const requestCode = pending && (
    <Button
      size="sm"
      variant={restart ? 'primary' : 'subtle'}
      disabled={busy}
      onClick={() => void runAction('strong:auth', { renew: pending.id })}
    >
      Request a new code
    </Button>
  )
  let status = view ? labels[view.state] : 'Checking connection…'
  let detail = 'Sync exercises, sets, reps and weights for daily recaps.'
  if (pending?.expired) {
    status = 'Strong verification expired'
    detail = 'The previous code expired. Request a new code to sign in again with your saved login.'
  } else if (pending?.earlier) {
    status = 'Previous sign-in incomplete'
    detail =
      'Opening settings didn’t send a new email. The earlier code may have expired. Request a new one with your saved login.'
  } else if (pending) {
    detail = 'Enter the six-digit code from Strong here to finish signing in and sync your workouts.'
  } else if (view?.state === 'unavailable') {
    detail = 'Restore Keychain access in Connections, then reopen Strong.'
  }

  return (
    <Block head="Strong account">
      <Row label={<span role="status">{status}</span>} sub={detail} last>
        {restart && requestCode}
        {!pending && !showLogin && (
          <Button
            size="sm"
            variant="primary"
            disabled={!view || view.state === 'unavailable'}
            loading={busy}
            onClick={() => void runAction(hasSession ? 'strong:sync' : 'strong:auth')}
          >
            {hasSession ? 'Sync workouts' : 'Connect to Strong'}
          </Button>
        )}
      </Row>
      {pending && !restart && (
        <Stack key={pending.id} gap="sm" mt="sm">
          <form
            onSubmit={(event) => {
              event.preventDefault()
              const form = event.currentTarget
              const code = String(new FormData(form).get('code') ?? '').trim()
              form.reset()
              void runAction('strong:auth', { verificationId: pending.id, code })
            }}
          >
            <Group align="flex-end" gap="sm">
              <TextInput
                name="code"
                label="Strong email code"
                autoComplete="one-time-code"
                inputMode="numeric"
                pattern="[0-9]{6}"
                title="Enter the six digits from Strong’s email"
                disabled={busy}
                required
              />
              <Button size="sm" type="submit" variant="primary" loading={busy}>
                Verify and sync
              </Button>
            </Group>
          </form>
          {pending.requestedAt && (
            <span className="sky-set-note" role="status">
              Sign-in requested {pending.requestedAt}
            </span>
          )}
          <details className="sky-set-note">
            <summary>Didn’t get the email?</summary>
            <p>
              Check spam for mail from strongapp.io. Requesting a new code uses your saved login and replaces this
              sign-in. Only the newest code will work here.
            </p>
            {requestCode}
          </details>
        </Stack>
      )}
      {showLogin && (
        <form
          onSubmit={(event) => {
            event.preventDefault()
            const fields = new FormData(event.currentTarget)
            void runAction('strong:auth', {
              username: String(fields.get('username') ?? ''),
              password: String(fields.get('password') ?? ''),
            })
          }}
        >
          <Stack gap="sm">
            <TextInput name="username" label="Strong email or username" autoComplete="username" required />
            <PasswordInput name="password" label="Strong password" autoComplete="current-password" required />
            <Group>
              <Button size="sm" type="submit" variant="primary" loading={busy}>
                Connect to Strong
              </Button>
            </Group>
          </Stack>
          <p className="sky-set-note">Sky saves your accepted login in this Mac’s Keychain.</p>
        </form>
      )}
      {hasSession && notice && (
        <p className="sky-set-note" role="status">
          {notice}
        </p>
      )}
      {problem && !(hasSession && needsLogin) && (
        <p className="sky-set-warn" role="alert">
          {problem}
        </p>
      )}
    </Block>
  )
}
