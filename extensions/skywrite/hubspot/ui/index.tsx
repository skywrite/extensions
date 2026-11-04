/**
 * HubSpot's screens in Sky: a card on person and organization pages, an
 * "Update deal" action on meeting files, and the extension's settings page.
 * Every button runs one of the extension's commands exactly as the terminal
 * would; the screens only show what those commands answer.
 */

import { Button, Group, Loader, Modal, Radio, ScrollArea, SegmentedControl, Stack, Table, Text } from '@mantine/core'
import { type ReactNode, useCallback, useEffect, useState } from 'react'

import type { ProfileRef, Run, RunAnswer, SettingsKit as Kit } from '@skywrite/core/extensions'

type DealRow = { id: string; name: string; stage: string; closed: boolean; amount?: string; url?: string }
type HubSpotRecord = { id: string; name: string; email?: string; title?: string; company?: string; domain?: string; lifecycle?: string; owner?: string; url?: string }
type Shown = { path: string; name: string; match: 'link' | 'email' | 'domain' | null; contact?: HubSpotRecord | null; company?: HubSpotRecord | null; deals: DealRow[]; fetched?: string; uploaded?: string }

const muted = { color: 'var(--mantine-color-dimmed)' }

function Line({ label, children }: { key?: string | number | null; label: string; children: ReactNode }) {
  return (
    <div style={{ display: 'flex', gap: 8, fontSize: '0.9em', lineHeight: 1.5 }}>
      <span style={{ ...muted, minWidth: 72 }}>{label}</span>
      <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{children}</span>
    </div>
  )
}

// ── the card on a person's or an organization's page ─────────────

/**
 * The card follows the column it sits in: a small heading, label and value
 * pairs, links where HubSpot has a page, and actions as quiet block links
 * the way the column's own Rename file reads.
 */
export function ProfileCard({ profile, run }: { profile: ProfileRef; run: Run }) {
  const person = profile.type === 'person'
  const arg = person ? { person: profile.id } : { org: profile.id }
  const [shown, setShown] = useState<RunAnswer | null>(null)
  const [busy, setBusy] = useState<'fetch' | 'upload' | null>(null)
  const [done, setDone] = useState<RunAnswer | null>(null)
  const [confirming, setConfirming] = useState(false)

  const load = useCallback(async () => setShown(await run(person ? 'hubspot:contact:show' : 'hubspot:org:show', arg)), [profile.id])
  useEffect(() => {
    setShown(null)
    setDone(null)
    setConfirming(false)
    void load()
  }, [load])

  const act = async (kind: 'fetch' | 'upload') => {
    setBusy(kind)
    setConfirming(false)
    const noun = person ? 'contact' : 'org'
    const answer = await run(`hubspot:${noun}:${kind}`, { ...arg, ...(kind === 'upload' ? { yes: true } : {}) })
    setDone(answer)
    setBusy(null)
    await load()
  }

  const data = shown?.status === 'success' ? (shown.data as Shown) : null
  const record = data ? (person ? data.contact : data.company) : null
  const matched = data?.match === 'link' ? null : data?.match === 'email' ? 'Matched by email, not linked yet' : data?.match === 'domain' ? 'Matched by its domain, not linked yet' : null
  const action = (kind: 'fetch' | 'upload', label: string, onClick: () => void) => (
    <Button size="compact-sm" className="sky-ext-card-action" loading={busy === kind} disabled={busy !== null} onClick={onClick}>
      {label}
    </Button>
  )

  return (
    <section className="sky-ext-card">
      <h3>HubSpot</h3>
      {!shown && <p className="sky-ext-card-note">Looking in HubSpot…</p>}
      {shown && shown.status !== 'success' && <p className="sky-ext-card-warn">{shown.message}</p>}
      {data && !record && <p className="sky-ext-card-note">{person ? 'Not in HubSpot yet.' : 'No company in HubSpot yet.'}</p>}
      {record && (
        <dl>
          <dt>{person ? 'Contact' : 'Company'}</dt>
          <dd>
            {record.url ? (
              <a href={record.url} target="_blank" rel="noreferrer">
                {record.name}
              </a>
            ) : (
              <span>{record.name}</span>
            )}
            {matched && <small>{matched}</small>}
          </dd>
          {record.owner && (
            <>
              <dt>Owner</dt>
              <dd>{record.owner}</dd>
            </>
          )}
          {record.lifecycle && (
            <>
              <dt>Stage</dt>
              <dd>{record.lifecycle}</dd>
            </>
          )}
          {record.title && (
            <>
              <dt>Title</dt>
              <dd>{record.title}</dd>
            </>
          )}
          {record.company && (
            <>
              <dt>Company</dt>
              <dd>{record.company}</dd>
            </>
          )}
          {record.domain && (
            <>
              <dt>Domain</dt>
              <dd>{record.domain}</dd>
            </>
          )}
          {data!.deals.length > 0 && (
            <>
              <dt>{data!.deals.length === 1 ? 'Deal' : 'Deals'}</dt>
              <dd>
                {data!.deals.map((deal) => (
                  <span key={deal.id}>
                    {deal.url ? (
                      <a href={deal.url} target="_blank" rel="noreferrer">
                        {deal.name}
                      </a>
                    ) : (
                      deal.name
                    )}
                    <small>{deal.stage}</small>
                  </span>
                ))}
              </dd>
            </>
          )}
          {(data!.fetched || data!.uploaded) && (
            <>
              <dt>Last</dt>
              <dd>
                {data!.fetched && <span>Fetched {data!.fetched}</span>}
                {data!.uploaded && <span>Uploaded {data!.uploaded}</span>}
              </dd>
            </>
          )}
        </dl>
      )}
      {data && record && action('fetch', 'Fetch from HubSpot', () => void act('fetch'))}
      {data && record && action('upload', 'Upload to HubSpot', () => void act('upload'))}
      {data && !record && !confirming && action('upload', 'Create in HubSpot', () => setConfirming(true))}
      {confirming && (
        <p className="sky-ext-card-note">
          Create {profile.name} in HubSpot?{' '}
          <Button size="compact-sm" variant="primary" onClick={() => void act('upload')}>
            Create
          </Button>{' '}
          <Button size="compact-sm" onClick={() => setConfirming(false)}>
            Cancel
          </Button>
        </p>
      )}
      {done && <p className={done.status === 'success' ? 'sky-ext-card-note' : 'sky-ext-card-warn'}>{done.status === 'success' ? done.log.join(' ') : done.message}</p>}
    </section>
  )
}

// ── "Update deal" on a meeting file ──────────────────────────────────

type Plan = {
  title: string
  text: string
  sends: string
  startedAt: string
  contacts: Array<{ id: string; name: string }>
  companies: Array<{ id: string; name: string }>
  unresolved: string[]
  deals: DealRow[]
  deal: DealRow | null
  existing: string | null
  sent?: boolean
  activity?: string
}

/** Meeting write-ups: the day's actions/meetings folder. */
export function appliesTo(file: string): boolean {
  return /(^|\/)actions\/meetings\/[^/]+\.md$/.test(file)
}

function UpdateDealDialog({ file, run, open, onClose, onSent }: { file: string; run: Run; open: boolean; onClose: () => void; onSent: () => void }) {
  const [plan, setPlan] = useState<RunAnswer | null>(null)
  const [dealId, setDealId] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [result, setResult] = useState<RunAnswer | null>(null)

  const preview = useCallback(async () => {
    setPlan(null)
    setResult(null)
    const answer = await run('hubspot:deal:update', { meeting: file, dryRun: true })
    setPlan(answer)
    setDealId((answer.data as Plan | undefined)?.deal?.id ?? null)
  }, [file])

  useEffect(() => {
    if (open) void preview()
  }, [open, preview])

  const send = async () => {
    setSending(true)
    const answer = await run('hubspot:deal:update', { meeting: file, ...(dealId ? { deal: dealId } : {}), yes: true })
    setResult(answer)
    setSending(false)
    if (answer.status === 'success') onSent()
  }

  const p = plan?.status === 'success' ? (plan.data as Plan) : null
  const choosing = p && !p.deal && p.deals.length > 1
  const nothing = p && !p.deal && p.deals.length === 0 && p.contacts.length === 0 && p.companies.length === 0
  const sent = result?.status === 'success' ? (result.data as Plan) : null

  return (
    <Modal opened={open} onClose={onClose} title="Update the deal in HubSpot" size="lg">
        {!plan && (
          <Group gap={8}>
            <Loader size="sm" />
            <Text size="sm">Reading the meeting and looking in HubSpot…</Text>
          </Group>
        )}
        {plan && plan.status !== 'success' && <Text c="red">{plan.message}</Text>}
        {p && !sent && (
          <Stack gap={10}>
            <div>
              <Text fw={600}>{p.title}</Text>
              <Text size="sm" style={muted}>
                {new Date(p.startedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}
              </Text>
            </div>
            {choosing ? (
              <Radio.Group label="More than one open deal fits. Which one?" value={dealId} onChange={setDealId}>
                <Stack gap={4} mt={4}>
                  {p.deals.map((d) => (
                    <Radio key={d.id} value={d.id} label={`${d.name} · ${d.stage}`} />
                  ))}
                </Stack>
              </Radio.Group>
            ) : (
              <Line label="Deal">{p.deal ? `${p.deal.name} · ${p.deal.stage}` : 'No open deal. The meeting goes on the people and company only.'}</Line>
            )}
            {p.contacts.length > 0 && <Line label="People">{p.contacts.map((c) => c.name).join(', ')}</Line>}
            {p.companies.length > 0 && <Line label="Company">{p.companies.map((c) => c.name).join(', ')}</Line>}
            {p.unresolved.length > 0 && <Line label="Left out">{p.unresolved.join(', ')}</Line>}
            {p.existing && <Line label="Note">Rewrites the meeting Sky sent before, instead of adding another.</Line>}
            <Line label="Sends">
              {p.sends}{' '}
              <a href="/settings/extensions/skywrite/hubspot" style={{ fontSize: '0.9em' }}>
                change
              </a>
            </Line>
            <ScrollArea.Autosize mah={280} type="auto" style={{ border: '1px solid var(--mantine-color-default-border)', borderRadius: 6 }}>
              <Text size="sm" p={10} style={{ whiteSpace: 'pre-wrap' }}>
                {p.text}
              </Text>
            </ScrollArea.Autosize>
            {result && result.status !== 'success' && <Text c="red">{result.message}</Text>}
            <Group justify="flex-end" gap={8}>
              <Button onClick={() => onClose()}>Cancel</Button>
              <Button variant="primary" loading={sending} disabled={Boolean(nothing) || Boolean(choosing && !dealId)} onClick={() => void send()}>
                Send to HubSpot
              </Button>
            </Group>
          </Stack>
        )}
        {sent && (
          <Stack gap={8}>
            <Text>
              {sent.existing ? 'Rewrote' : 'Logged'} the meeting in HubSpot{sent.deal ? ` on ${sent.deal.name}` : ''}.
            </Text>
            {sent.deal?.url && (
              <a href={sent.deal.url} target="_blank" rel="noreferrer">
                Open the deal in HubSpot ↗
              </a>
            )}
            <Group justify="flex-end">
              <Button variant="primary" onClick={() => onClose()}>
                Done
              </Button>
            </Group>
          </Stack>
        )}
    </Modal>
  )
}


type MeetingStatus = { path: string; sent: boolean; meeting?: string; deal?: string; updated?: string }

/** The card in a meeting's column: whether it went to HubSpot, and the way to send it. */
export function FileCard({ file, run }: { file: string; run: Run }) {
  const [status, setStatus] = useState<RunAnswer | null>(null)
  const [open, setOpen] = useState(false)
  const load = useCallback(async () => setStatus(await run('hubspot:meeting:status', { meeting: file })), [file])
  useEffect(() => {
    setStatus(null)
    void load()
  }, [load])
  const data = status?.status === 'success' ? (status.data as MeetingStatus) : null
  return (
    <section className="sky-ext-card">
      <h3>HubSpot</h3>
      {!status && <p className="sky-ext-card-note">Looking…</p>}
      {status && !data && <p className="sky-ext-card-warn">{status.message}</p>}
      {data && (
        <p className="sky-ext-card-note">
          {data.sent ? `Sent${data.updated ? ` ${data.updated}` : ''}. Sending again rewrites that entry.` : 'Not sent yet.'}
        </p>
      )}
      <Button size="compact-sm" className="sky-ext-card-action" onClick={() => setOpen(true)}>
        {data?.sent ? 'Send again' : 'Update deal in HubSpot'}
      </Button>
      <UpdateDealDialog file={file} run={run} open={open} onClose={() => setOpen(false)} onSent={() => void load()} />
    </section>
  )
}

// ── the settings page ─────────────────────────────────────────────────

type Check = { what: string; ok: boolean; scopes: string[] }

export function Settings({ run, ui }: { run: Run; ui: Kit }) {
  const { Block, Row, mono } = ui
  const [auth, setAuth] = useState<RunAnswer | null>(null)
  const [settings, setSettings] = useState<RunAnswer | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    void run('hubspot:auth').then(setAuth)
    void run('hubspot:settings').then(setSettings)
  }, [])

  const choose = async (upload: string) => {
    setSaving(true)
    setSettings(await run('hubspot:settings', { upload }))
    setSaving(false)
  }

  const connection = auth?.status === 'success' ? (auth.data as { connected: boolean; keyTail?: string; checks?: Check[]; missing?: string[] }) : null
  const current = settings?.status === 'success' ? (settings.data as { settings: { upload: string }; choices: { upload: string[] } }) : null

  return (
    <>
      <Block
        head="Connection"
        note="Sky signs in with a HubSpot service key, made in HubSpot under Development › Keys › Service keys and kept in the keychain as hubspot / service-key."
      >
        {!auth && <Row label="Checking the key…" last />}
        {auth && !connection && <Row label="The check failed" sub={auth.message} last />}
        {connection && !connection.connected && <Row label="Not connected" sub="Add the key under Connections › Keychain as hubspot / service-key." last />}
        {connection?.connected && (
          <>
            <Row label="Service key" sub="What the key lets Sky do, asked of HubSpot just now.">
              {connection.keyTail ? mono(`…${connection.keyTail}`) : null}
            </Row>
            {(connection.checks ?? []).map((check, i, all) => (
              <Row
                key={check.what}
                label={`${check.ok ? '✓' : '✗'} ${check.what[0].toUpperCase()}${check.what.slice(1)}`}
                sub={check.ok ? undefined : `Needs one of: ${check.scopes.join(', ')}`}
                last={i === all.length - 1}
              />
            ))}
          </>
        )}
      </Block>
      <Block head="Meeting updates">
        <Row
          label="What a meeting update sends"
          sub="The summary sends the meeting summary, decisions and action items. Questions and loose ends stay in your notebook. Full notes sends the whole write-up."
          last
        >
          {current && (
            <SegmentedControl
              size="xs"
              disabled={saving}
              data={current.choices.upload}
              value={current.settings.upload}
              onChange={(value) => void choose(value)}
            />
          )}
        </Row>
      </Block>
    </>
  )
}

// ── the extension's own page ──────────────────────────────────────────

export const nav = { label: 'HubSpot' }

type LinkedRow = { type: 'person' | 'org'; name: string; path: string; id: string; fetched?: string; uploaded?: string }
type Linked = { rows: LinkedRow[]; people: number; orgs: number }
type ProfileIndex = Map<string, { type: 'person' | 'org'; slug: string }>

/** The people index Sky's People page uses, so a linked file opens on its profile page. */
async function loadProfileIndex(): Promise<ProfileIndex> {
  const index: ProfileIndex = new Map()
  try {
    const r = await fetch('/people/_api')
    if (!r.ok) return index
    const body = (await r.json()) as Record<string, unknown>
    for (const value of Object.values(body)) {
      if (!Array.isArray(value)) continue
      for (const row of value as Array<{ id?: string; slug?: string; type?: 'person' | 'org' }>) {
        if (row.id && row.slug && row.type) index.set(row.id, { type: row.type, slug: row.slug })
      }
    }
  } catch {
    // The page still lists the files; they open in the explorer instead.
  }
  return index
}

export function Page({ run, navigate }: { run: Run; navigate: (to: string) => void }) {
  const [auth, setAuth] = useState<RunAnswer | null>(null)
  const [linked, setLinked] = useState<RunAnswer | null>(null)
  const [index, setIndex] = useState<ProfileIndex>(new Map())

  useEffect(() => {
    void run('hubspot:auth').then(setAuth)
    void run('hubspot:linked').then(setLinked)
    void loadProfileIndex().then(setIndex)
  }, [])

  const connection = auth?.status === 'success' ? (auth.data as { connected: boolean; missing?: string[] }) : null
  const data = linked?.status === 'success' ? (linked.data as Linked) : null
  const hrefOf = (row: LinkedRow) => {
    const profile = index.get(row.path)
    return profile ? `/${profile.type === 'person' ? 'people' : 'orgs'}/${profile.slug}` : `/explorer/${row.path.split('/').map(encodeURIComponent).join('/')}`
  }

  return (
    <Stack gap={16}>
      <div>
        <Text fw={600}>Connection</Text>
        {!auth && (
          <Text size="sm" style={muted}>
            Checking…
          </Text>
        )}
        {auth && !connection && <Text size="sm" c="red">{auth.message}</Text>}
        {connection && (
          <Text size="sm" style={muted}>
            {connection.connected
              ? connection.missing?.length
                ? `Connected. ${connection.missing.length} scope${connection.missing.length === 1 ? '' : 's'} still missing.`
                : 'Connected, with every scope the extension uses.'
              : 'Not connected.'}{' '}
            <a href="/settings/extensions/skywrite/hubspot">Settings</a>
          </Text>
        )}
      </div>
      <div>
        <Text fw={600}>Linked to HubSpot</Text>
        {!linked && (
          <Text size="sm" style={muted}>
            Reading the notebook…
          </Text>
        )}
        {linked && !data && <Text size="sm" c="red">{linked.message}</Text>}
        {data && data.rows.length === 0 && (
          <Text size="sm" style={muted}>
            Nothing yet, across {data.people} people and {data.orgs} organizations. Fetch or Upload on a person or organization page links it.
          </Text>
        )}
        {data && data.rows.length > 0 && (
          <Table verticalSpacing={4} horizontalSpacing={8} withRowBorders={false}>
            <Table.Tbody>
              {data.rows.map((row) => (
                <Table.Tr key={row.path}>
                  <Table.Td style={{ width: 90, ...muted }}>{row.type === 'person' ? 'Person' : 'Org'}</Table.Td>
                  <Table.Td>
                    <a
                      href={hrefOf(row)}
                      onClick={(event) => {
                        event.preventDefault()
                        navigate(hrefOf(row))
                      }}
                    >
                      {row.name}
                    </a>
                  </Table.Td>
                  <Table.Td style={muted}>{row.fetched ? `fetched ${row.fetched}` : ''}</Table.Td>
                  <Table.Td style={muted}>{row.uploaded ? `uploaded ${row.uploaded}` : ''}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </div>
    </Stack>
  )
}
