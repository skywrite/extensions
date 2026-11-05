---
created: 2026-11-04
updated: 2026-11-04
---

# AGENTS.md

Project knowledge for AI coding agents.
This is the only agent instruction file in the repo.

## ⛔ NEVER COMMIT REAL NOTEBOOK OR CRM DATA

This repo is **public**, and a leaked name pushed to GitHub cannot be unpublished.
Nothing observed in the personal notebook (`~/Sky`, or wherever Sky's `dir` points) or in a connected service such as
HubSpot may appear in code, comments, test fixtures, command `usage` examples, docs, or commit messages.
That includes people, companies, deals, emails, phone numbers, account and record IDs, file paths and dates.
Use clearly synthetic data instead, as the tests do: `Jane Doe`, `Atlas`, `jane@atlas.example`, contact ID `101`.
Keys and tokens never enter the repo; an extension reads them from Sky's keychain through `@skywrite/core/secrets`.

It's fine to use a real value transiently to **verify** behavior, but scrub it from every committed file afterward.
**Before every commit, grep the staged diff for every real name or value you saw:**
`git diff --staged | grep -i "<name>"`.

## Project Overview

[Sky](https://github.com/skywrite/sky) is a CLI and file system for organizing your life.
Everything in it is a markdown file with YAML front matter.
This repo holds Sky's extensions: one folder each under `extensions/<author>/<slug>/`, grouped by GitHub handle.
An extension adds commands, screens in Sky's web app, and settings.
Version 1 extensions are trusted code: each runs inside Sky and can do whatever Sky can.

`extensions/skywrite/hubspot` is the first.
It brings HubSpot contacts, companies and deals into the notebook and sends meeting updates back.

How extensions work is documented in the Sky repo.
Read its `src/lib/extensions/docs/README.md` before changing a manifest, a command or a screen.
The rulings, and what was set aside until other authors appear, are in its `docs/topics/extensions/README.md`.

## Project Structure

```
extensions/
  <author>/            # the author's GitHub handle
    <slug>/            # one extension, with its own bun.lock and gitignored node_modules
      package.json     # the manifest: npm's fields plus Sky's `sky` block
      commands/        # its commands, named by path under the slug
      lib/             # helpers, never commands
      ui/index.tsx     # its screens, when it has any
      README.md        # what it does, how to connect it, its commands and screens
```

## Development

Working on an extension needs a Sky checkout, because Sky links its own packages in from it.

```bash
# From the repo root: install into Sky, which links Sky's packages into node_modules
sky extensions:add extensions/<author>/<slug>

# From the extension's folder
bun test                                                   # unit tests
<sky-checkout>/src/node_modules/.bin/tsc -p tsconfig.json  # typecheck with Sky's TypeScript 7
```

- `sky extensions:add` links the folder into `~/.sky/extensions/<author>/<slug>` and runs `bun install` there.
  It then links Sky's packages into `node_modules`, plus React and Mantine when the extension has screens.
  Because Sky loads the folder through that link, edits in this checkout are live.
- Sky's packages are optional peer dependencies, so a plain `bun install` leaves them out.
  The tests and the typecheck fail until `sky extensions:add` has run.
- A new command file isn't seen until Reload on Settings › Extensions,
  or until any terminal command refreshes the command manifest.
- **Run the tests and the typecheck after changing an extension's code, and before committing.**
- Extensions run on the Bun that runs Sky; use the version the Sky repo pins in `.bun-version`.

## Testing

- Runner: `bun test`, with `describe`, `test` and `expect` from `bun:test`
- Files: colocated with source, named `*_test.ts`
- Run one file: `bun test lib/mapping_test.ts`
- Fixtures use synthetic data only; see the rule at the top

## Key Conventions

### Manifest

The manifest is the extension's `package.json`; Sky checks it at install and names the first field that is wrong.

- `name` is the slug.
  `author` carries `name`, `email` and `url`.
  `author.url` is a GitHub profile, which makes the identity `author/slug`.
- The `sky` block holds the format version `manifest` (now `1`), the display `name`, and `categories`.
  Categories come from Sky's fixed list, and the first one is the shelf.
- `repository.directory` is the extension's folder, `extensions/<author>/<slug>`; update it when the folder moves.

### Sky's Packages and Imports

- Import Sky's APIs from `@skywrite/commands` and `@skywrite/core/<subpath>`,
  such as `models`, `documents` and `secrets`.
- Name `@skywrite/core` and `@skywrite/commands` as optional peer dependencies, never as dependencies.
- Never add React or Mantine as dependencies either; Sky links its own copies in, so the page has one copy of each.
- Inside an extension, import relatively with the `.ts` extension:
  `import { HubSpotClient } from '../../lib/client.ts'`.

### Commands

- The path under `commands/` names the command after the slug: `commands/contact/fetch.ts` is `hubspot:contact:fetch`.
- A command file default-exports a class extending `Command` from `@skywrite/commands`.
  The class has a static `description` and a `run()` that returns a `CommandResult`.
- `description` holds the full `name`, a one-line `description`, `usage` examples and the `params` (`Arg`, `Flag`).
  Most also carry a `descriptionLong`.
- `@AIChatTool()` on the class also makes the command a chat tool.

### Screens

- `ui/index.tsx` exports any of `ProfileCard`, `FileAction`, `FileCard`, `Settings` and `Page`.
  `FileAction` and `FileCard` come with `appliesTo(file)`, and `Page` with `nav: { label }`.
- Import the contract's types from `@skywrite/core/extensions` instead of redeclaring them.
- Each screen receives `run`, which runs one of the extension's own commands.
  It answers with the command's result and printed lines, and a run gets two minutes.
  A button in a screen runs the terminal command as-is.
- `Settings` is built from the `ui` blocks it receives, like Sky's other settings pages.

### Writing the Notebook

- Write notebook files only through `@skywrite/core/documents`, the service's versioned document save.
  It answers a conflict instead of overwriting an edit that landed meanwhile.
- Match names with the people index from the same package, the surface Sky's own name resolution uses.

## Dependencies

- Each extension is its own install, with its own `bun.lock` and gitignored `node_modules`.
  There is no install at the repo root.
- Add a dependency from the extension's folder with `bun add --exact <package>`.
  Check the latest stable version with `npm view <package> version` first.

## Documentation

- Every doc, this one included, opens with YAML front matter carrying `created:` and `updated:` dates (`YYYY-MM-DD`).
  Bump `updated:` on every edit.
- Wrap prose at roughly 120 characters per source line, and start each sentence on a new line so diffs stay readable.
  Keep code, tables and URLs intact when wrapping would damage them.
- When an extension's commands, screens or setup change, update its README to match.
- When the repo's layout changes, update the install instructions in the root README.

## Questions Are Questions, Not Requests

When the user asks a question, answer it. Do not write code.

- "Should we do X?" → Give your opinion. Do NOT implement X.
- "Why does this work this way?" → Explain. Do NOT refactor it.
- "What do you think about this approach?" → Discuss. Do NOT rewrite the code.

Only write code when explicitly asked: "do it", "yes", "go ahead", "build it".

## Git and Commits

- Never stage or commit files without explicit permission
- Never create a branch; commit directly on `main`
- Keep history linear: never merge, and never create a merge commit
- If `origin/main` has moved, rebase onto it (`git pull --rebase`)
- Always check `git diff --staged` before committing, and grep it for real data (see the rule at the top)
- Commit message format: [Conventional Commits](https://www.conventionalcommits.org/) — `type(scope?): subject`
- Scope: the extension's slug for a change inside one extension, such as `hubspot`
- Types: feat, fix, docs, style, refactor, perf, test, chore, revert, build, ci
- Examples:
  - `feat(hubspot): the HubSpot extension`
  - `refactor: move extensions under extensions/<author>/<name>`
  - `docs(agents): add agent instructions`
