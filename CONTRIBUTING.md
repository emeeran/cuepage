# Contributing

Thanks for helping out. This covers setup, the checks that will actually stop your commit, and
how a release happens.

## Setup

```bash
npm install
npm run dev        # esbuild watch -> main.js (development, unminified, inline sourcemap)
```

Point a test vault at the repo (or symlink the folder into
`<vault>/.obsidian/plugins/youtube-to-note/`) and reload the plugin to see your changes.

## Commands

| Command                     | What it does                                                       |
| --------------------------- | ------------------------------------------------------------------ |
| `npm run dev`               | esbuild watch, development build to `main.js`.                     |
| `npm run build`             | Production bundle: minified, `main.js` in the repo root.           |
| `npm run type-check`        | `tsc --noEmit`.                                                    |
| `npm run lint`              | ESLint over `src/` only — 0 errors expected.                       |
| `npm run lint:fix`          | ESLint with `--fix`.                                               |
| `npm run format`            | Prettier over `src/**/*.ts`.                                       |
| `npm run format:check`      | Prettier check (no writes).                                        |
| `npm run test`              | Jest.                                                              |
| `npm run test:watch`        | Jest in watch mode.                                                |
| `npm run test:coverage`     | Jest with coverage (writes `coverage/`).                           |
| `npm run eval:prompts`      | Run the prompt eval against a real provider (see [Tests](#tests)). |
| `npm run package:extension` | ZIP the Chrome extension into `dist/` for the Web Store.           |
| `npm version <x.y.z>`       | Bump the plugin version (see [Releasing](#releasing)).             |

Notes:

- `main.js` is **gitignored** — it's a build artifact, produced by `npm run build` and
  published by CI. Don't commit it.
- Formatting is owned by **Prettier** (4-space, single quotes, 120 cols, trailing commas).
  Don't add an ESLint `indent` rule — it fights Prettier; that settlement is deliberate.
- `npm run lint` and `npm run format` scope to `src/`; Markdown/JSON formatting happens
  through lint-staged on the files you actually touch.

## Tests

Jest + ts-jest + jsdom. `obsidian` is mocked in `tests/__mocks__/obsidian.ts`. Tests live in
`tests/unit/`. If you touch `src/services/`, `src/ai/`, or the pipeline in `src/main.ts`, add
or extend a spec in the same change — the pipeline, the providers and the settings tab are the
thinnest-covered areas.

### Changing a prompt

The fully assembled prompt for every format is snapshotted in
`tests/unit/services/prompt-snapshots.spec.ts`. Each format has one full snapshot, and each
setting (timestamp links, a text-only provider, modes, user instructions) is stored as a line
diff against it. Any edit to a template, the shared rules or the assembly fails that suite
until you update it with `npx jest prompt-snapshots -u`. Read the snapshot diff before you
commit: it is the exact change the model will see.

Snapshots show what the prompt says, not whether models follow it. For that, run the eval:

```bash
GROQ_API_KEY=… npm run eval:prompts -- --provider groq
npm run eval:prompts -- --provider gemini --format quick-notes,article --timestamps
npm run eval:prompts -- --dry-run   # build the prompts only
```

It sends one fixed, synthetic video (`tests/fixtures/eval-talk.ts`) through each format and
checks each reply with `checkNoteStructure` (`src/templates/format-check.ts`). The checks are:
expected sections present (a missing tail is reported as a likely output-token cut-off), the
word limit, unfilled `[placeholders]`, example diagram nodes, preambles and code-fenced
replies. "Not covered in the video." is counted as a warning. Keys are read from the
environment only (`GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`,
`HUGGINGFACE_API_KEY`, `OLLAMA_API_KEY`), never from `data.json`. Prompts, raw replies,
assembled notes and `report.md` are written to `eval-output/` (gitignored). The script exits 1
when any note fails, so you can compare a prompt change before and after on the same provider.

## Branches and commits

- Branch names: `feature/…`, `fix/…`, `chore/…`, `docs/…`.
- Conventional commits: `feat:`, `fix:`, `chore:`, `docs:`, `test:`, with an optional scope —
  `fix(transcript): …`.
- No AI-generated co-author trailers in commit messages.

## Pre-commit and pre-push hooks (they block)

`.husky/pre-commit` runs, in order:

1. `npx lint-staged` — ESLint `--fix` + Prettier on staged `ts/tsx/js/jsx`, Prettier on staged
   `json/md/yml/yaml`;
2. `npm run type-check`;
3. `npx jest`.

`.husky/pre-push` runs `npm test`.

A non-zero exit aborts the commit or push — there is no `|| echo skipped` escape hatch. If a
hook fails, fix the code (or run `npm run lint:fix` / `npm run format` and re-stage). Don't
use `--no-verify` to get past it.

CI runs the same gates plus a build on every push to `main`/`develop` and every PR, so
anything you skip locally surfaces there anyway.

## Extension (Chrome)

Plain JS, MV3, **no build step**: edit the files in `extension/chrome-extension/` directly.

- Package for upload with `npm run package:extension` → `dist/youtube-to-note-ext-<version>.zip`
  (gitignored, regenerated each time; `manifest.json` sits at the ZIP root as the store
  requires).
- The extension is versioned **independently** of the plugin: bump `version` in
  `extension/chrome-extension/manifest.json` and keep the version comment in
  `content_script.js` / `background.js` in sync. Do **not** use `npm version` for it — that
  flow targets the plugin.
- It declares **zero permissions**. If a change seems to need one, it's almost always
  avoidable — see `extension/PUBLISH.md` for why, and `PRIVACY.md` for what the extension may
  touch.
- Store submission checklist and review notes: [`extension/PUBLISH.md`](extension/PUBLISH.md).

## Releasing

The plugin is released from a tag; CI builds and publishes the assets.

1. Make sure `main` is green (CI runs lint, type-check, tests, build).
2. Update `CHANGELOG.md` — move the `[Unreleased]` entries under the new version heading.
3. Run:

    ```bash
    npm version x.y.z        # e.g. npm version 2.1.0
    git push --follow-tags
    ```

    `npm version` bumps `package.json`, then runs `version-bump.mjs`, which writes the same
    version into `manifest.json` and appends `{ "x.y.z": minAppVersion }` to `versions.json`
    (sorted, strict x.y.z validated), and stages both. It also creates the `x.y.z` tag — no
    `v` prefix (`.npmrc` sets `tag-version-prefix`), because Obsidian installs from the release
    whose tag equals the manifest version exactly.

4. Pushing the `x.y.z` tag triggers the release job, which builds and attaches `main.js`,
   `manifest.json` and `styles.css` to the GitHub release. Those three files are what users
   install.

The Chrome extension is released separately, by uploading a freshly packaged ZIP to the Web
Store — see `extension/PUBLISH.md`.

## Where known issues live

Known limitations and deferred work (streaming, the ESLint 9 migration, accepted risks) are
tracked as GitHub issues. Check the open list before picking up work, and reference the issue
your change addresses in the PR.

## Reporting issues

Open a GitHub issue with the Obsidian version, the plugin version (**Settings → YouTube to
Note**, or `manifest.json`), the provider you used, and the console output. **Never paste your
API keys** — and if you accidentally did, rotate the key at the provider.
