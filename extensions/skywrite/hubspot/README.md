---
created: 2026-09-26
updated: 2026-09-26
---

# HubSpot

Contacts, companies and deals in your notebook, and meeting updates back to
HubSpot. The first Sky extension.

## Connect

The key is a HubSpot service key, made under Development › Keys › Service
keys with read and write on contacts, companies and deals. Store it under
Settings › Connections › Keychain as `hubspot` / `service-key`, or with
`sky hubspot:auth --key …`. `sky hubspot:auth` then names any scope the
key still lacks.

## Commands

- `hubspot:contact:show <person>` and `hubspot:org:show <org>` — what HubSpot
  holds: the record, its owner, its deals. Reads only.
- `hubspot:contact:fetch <person>` and `hubspot:org:fetch <org>` — HubSpot
  into the file. Fills only empty fields and records the id under `hubspot:`.
- `hubspot:contact:upload <person>` and `hubspot:org:upload <org>` — the
  file to HubSpot, updating the linked or matching record, else creating one
  after asking.
- `hubspot:deal:update <meeting file>` — the meeting's write-up to HubSpot as
  a completed meeting on its open deal, with its people and company.
  `--dry-run` shows everything first. The company and people on your own
  team, by the HubSpot users' email domains, are left out. The HubSpot
  meeting id goes under `hubspot:` in the file, so a second run rewrites it.
- `hubspot:linked` — the people and organizations in the notebook that
  carry a HubSpot link, with when each was fetched or uploaded. Reads only.
- `hubspot:meeting:status <meeting file>` — whether the file was sent to
  HubSpot, from the file alone. Reads only.
- `hubspot:settings` — what a meeting update sends: the summary, decisions
  and action items, or the full notes.
- `hubspot:auth` — the key and every scope it still lacks.

Nothing syncs on its own. Every command but settings is a chat tool; the
ones that write ask first.

## Screens

- A HubSpot card on person and organization pages: the record, owner,
  stage and deals, with Fetch and Upload.
- A HubSpot card in a meeting's column: whether the meeting was sent, and
  "Update deal in HubSpot", which opens the preview, a choice when more than
  one open deal fits, and Send.
- Settings › Extensions › HubSpot: the key's scopes and the upload setting.
- A HubSpot entry in the sidebar, beside People & Orgs: the connection and
  everything linked, each opening on its profile page.

Writes go through Sky's versioned document save, so an edit open in the
browser at the same moment is a conflict, never lost. Name lookups use
Sky's people index; email and domain lookups read the files once per run.

## Layout

`commands/` holds the commands, named by path under the extension's slug.
`lib/` holds the HubSpot client, the keychain read, the notebook lookup,
the field mapping and the meeting reading. `ui/index.tsx` holds the screens. The manifest is `package.json`, with Sky's fields in its `sky`
block.
