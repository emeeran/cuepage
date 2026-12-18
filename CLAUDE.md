# CLAUDE.md — YouTube to Note (Obsidian plugin)

Reference for anyone (human or AI) working in this repo. Keep this in sync with the code.

## What this is

An Obsidian plugin (+ companion Chrome extension) that turns a YouTube video into a
structured Markdown note in the vault: fetches transcript + metadata, asks a configured AI
provider to analyze it, and saves the result. TypeScript, esbuild, MIT. Plugin and extension
are versioned independently (plugin **2.2.0**, extension **2.1.0** at the time of writing).

## Architecture (service-oriented)

Entry points all converge on `processYouTubeVideo(url, options?)` in `src/main.ts`:

```
URL detection (ribbon / command / clipboard / obsidian:// handler / file-watcher)
  -> processYouTubeVideo(url, options: ProcessRunOptions)     src/main.ts
       options = ProcessingOptions { format, model, userInstructions,
                 onProgress(stage, detail), signal } + per-run
                 provider/model/maxTokens/temperature/autoFallback
       1. duplicate check       ProcessingHistoryService.find(videoId) -> warn, never block
       2. progress('metadata')  VideoDataService   oEmbed, falling back to the watch-page
                                                 scrape on ANY oEmbed failure
       3. progress('transcript') TranscriptService.fetchTranscriptOutcome
                -> TranscriptOutcome: ok { fullText, segments, language, truncated }
                   | failure { reason: restricted|private|unavailable|no-captions|
                     network|unknown }
                hard failures (restricted/private/unavailable) abort the run with a typed
                Notice; no-captions returns { ok: true } and yields a metadata-only note
                with a warning
                caches: memory (7d) + optional disk (settings.persistTranscriptCache)
       4. progress('prompt')    PromptService      template + transcript -> prompt
                transcript is rendered with [MM:SS] markers at minute boundaries when
                settings.includeTimestamps is on, so cited times are real caption timings
                trimming to the format's budget is reported back via onTruncated
       5. progress('ai')        provider chain driven here (per-provider attribution)
                aiService.processWith(name, prompt, model, undefined, false,
                                      { signal, maxTokens, temperature })
                each request is bounded at 60s (REQUEST_TIMEOUT_MS)
       6. progress('save')      FileService        save note, conflict handling
       returns ProcessingResult (success | error | cancelled + warnings + attribution)
```

Every outcome — success, failure, cancellation — comes back as a `ProcessingResult`; the
pipeline never throws at its caller. Once `saveToFile` returns, the run is committed as a
success with its `filePath`: nothing after it (history write, a late cancel) may undo that. `signal` (modal close / plugin unload) aborts in-flight
provider fetches via `AIRequestOptions.signal`. YouTube-side fetches (watch page, captions,
innertube) are bounded at 15s by `withTimeout` and honour the same signal.

Gemini providers additionally attach the YouTube URL as a `fileData` part (native
multimodal ingestion) when the model supports it.

**Configuration validity is provider-agnostic.** `ValidationUtils.validateSettings`
(`src/validation.ts`) accepts ANY one of the five keyed providers, or env-var mode with a
non-empty `environmentPrefix`. A key whose prefix does not match its provider is returned as
a `warning` and never blocks. The settings tab's READY/SETUP badge
(`validateConfiguration`) applies the same rule — keep the two in sync.

**Batch intake** (`src/components/features/youtube/youtube-modal-utils.ts`) de-duplicates on
the extracted video id and caps a batch at `MAX_BATCH_URLS` (50); a retry seeds from the
failures only (`buildFailureRetry`), with an explicit "Retry all" alongside it. `ModalManager`
refuses a second concurrent modal.

## Where things live

- `src/main.ts` — plugin class, `processYouTubeVideo`, settings load (incl. legacy key migration).
- `src/types.ts` — shared contracts: `ProcessingOptions`/`ProcessStage`, `ProcessingResult`,
  `TranscriptOutcome`, `AIRequestOptions`, `TranscriptSegment`.
- `src/services/youtube-page.ts` — proxy-free watch-page fetch + brace-balanced
  `ytInitialPlayerResponse` parser (shared by transcript + metadata), and the innertube
  ANDROID fallback used for age-restricted videos (15s timeout).
- `src/services/transcript-service.ts` — `fetchTranscriptOutcome`: caption-track selection,
  playability classification, timedtext parsing (both `<text>` and `<t>` shapes), a
  150k-char source ceiling, and the innertube retry for restricted videos.
- `src/services/transcript-cache.ts` — opt-in on-disk transcript cache
  (`<plugin dir>/cache/transcripts/<videoId>.<lang>.json`, 7-day TTL, best-effort). Entries
  are shape-validated on read (a malformed file is a miss and is deleted), writes go to a
  unique temp file before an atomic rename, and the cache is pruned to
  `TRANSCRIPT_CACHE_MAX_FILES` (200) after each write.
- `src/services/prompt-service.ts` — prompt assembly (role-first, transcript-last; shared
  rules in `SHARED_OUTPUT_RULES`), per-format transcript budgets,
  `buildMinuteMarkedTranscript` (the `[MM:SS]` markers that make cited timestamps real),
  `[MM:SS](url&t=…)` timestamp links (built on `stripStartPosition(url)`, so an incoming
  `t=` never stacks), deterministic transcript index for
  complete-transcription, `onTruncated` reporting with real numbers, `customPrompts` override
  resolution. `processAIResponse` assembles the finished note deterministically — frontmatter,
  embed, thumbnail and `## Source` are never left to the model, and `## Resources` /
  `## Source` are de-duplicated case-insensitively.
- `src/services/ai-service.ts` — provider map, `processWith` (restores the provider's model
  in `finally`), live `listModels` with a 1h cache. Generation parameters are per-request:
  `maxTokens`/`temperature` ride on `AIRequestOptions` rather than mutating shared provider
  singletons.
- `src/services/processing-history.ts` — history + `withPluginDataLock`, the write mutex
  shared with `saveSettings`. History lives under `PROCESSING_HISTORY_KEY`; `_settings` never
  carries it, and `saveSettings` re-reads inside the lock to keep the on-disk history.
- `src/services/service-container.ts` — constructs providers; resolves keys via SecureConfigService.
- `src/ai/*` — one client per provider, all extend `BaseAIProvider` (`base.ts`);
  `src/ai/error-utils.ts` holds the shared `sanitizeRemoteMessage` / `createAbortSignal` /
  `MODEL_LIST_TIMEOUT_MS` (15s) / `REQUEST_TIMEOUT_MS` (60s) helpers, and **all** provider
  HTTP-failure copy: `describeHttpFailure` (one message per status; usage-limit and credit
  bodies win over the status, except on 401/404) fed by `extractRemoteMessage`. A provider
  never formats a status itself — it declares `httpErrorCopy: HttpErrorCopy` (keys / billing
  URL, per-status or catch-all overrides) and calls `await this.handleAPIError(response)`,
  which is a no-op on 2xx.
- `src/components/features/youtube/youtube-url-modal.ts` — the main UI modal (multi-URL,
  stage checklist, retry-failures-only, partial-success links, attribution);
  `youtube-modal-utils.ts` holds its DOM-free helpers (`MAX_BATCH_URLS`, `buildFailureRetry`,
  `failedUrlsOf`, the keyboard/timing helpers, `obsidianTheme` / `themeToggleLabel`). The
  modal starts in Obsidian's theme and follows `css-change` until the user toggles; scope
  shortcuts use `Mod`, never `Ctrl` (a spec guards this).
- `src/settings-tab.ts` — settings UI incl. per-format prompt template editors.
- `src/templates/`, `src/constants/` — format templates (built-in + `FORMAT_META`), messages.
- `extension/chrome-extension/` — MV3 extension (plain JS, no build step), **zero
  permissions** (no `permissions`, no `host_permissions`).

## Conventions

- **Formatting:** prettier (4-space, single-quote, 120, trailing-comma all) + eslint
  (ESLint 10 flat config, `eslint.config.mjs`, typed via `typescript-eslint`'s project
  service). **All** formatting is owned by prettier — do not add `indent`, `quotes`, `semi`,
  `max-len` or any other stylistic rule to the eslint config (they are deprecated, and they
  conflict); eslint is for correctness and code-health rules only. Run `npm run lint` / `npm run format`.
- **Error handling:** throw `Error` (+ `ErrorHandler.handle` for user-facing Notices); `null`
  returns only at fetch boundaries. Do not swallow errors silently — log at minimum, with
  `logger.warn|debug(msg, context, { error: errorMessage(error) })` (`errorMessage` lives in
  `src/services/logger.ts`). A `catch` may stay silent only when the exception _is_ the answer
  (invalid base64, an unparseable URL, a non-JSON error body) and a comment or docstring says so.
  A spec that mocks the logger module must spread `jest.requireActual` so `errorMessage` survives.
  Compose a message once, where the failure is understood; `ErrorHandler` only displays it
  and must never re-read or re-word a message.
- **Naming:** `Service` / `Handler` / `Utils` suffixes are the established convention — match it.
- **UI voice:** emoji-rich (the codebase's intentional tone) — keep it, don't strip it.
- **Network:** use Obsidian's `requestUrl` (CORS-free) for YouTube fetches; `fetch` is fine
  for provider APIs. New fetches get a timeout (`withTimeout` for `requestUrl`,
  `BaseAIProvider.fetchWithTimeout` for `fetch`) and honor `AIRequestOptions.signal`.
- **Styling:** presentation lives in `styles.css`; code toggles classes / `data-*`
  attributes. A runtime value (a width, an anchor position) is passed as a `--ytc-*` custom
  property via `style.setProperty` and consumed by the stylesheet — never `el.style.x = …`
  (a spec guards this). Most rules carry `!important`, which also beats inline styles.
- **Security:** keys via header not URL query; sanitize remote error text via
  `sanitizeRemoteMessage` (in `src/ai/error-utils.ts`) before embedding it in thrown Errors;
  never `innerHTML` untrusted strings (use `textContent` / `DOMParser`); YAML values via
  `escapeYamlScalar`, HTML attributes via `escapeHtmlAttr`; never log raw protocol params.

## Commands

```
npm run dev               # esbuild watch
npm run build             # production bundle -> main.js (minified, untracked)
npm run type-check        # tsc --noEmit
npm run lint              # eslint src (flat config; 0 errors expected)
npm run lint:fix          # eslint --fix
npm run format            # prettier --write src/**/*.ts
npm run format:check      # prettier --check
npm run test              # jest
npm run test:coverage     # jest --coverage
npm run package:extension # ZIP the Chrome extension -> dist/
npm run version           # version-bump.mjs; run via `npm version <x.y.z>`
```

CI (`.github/workflows/ci.yml`) runs `test` → `build` → `release` plus `package-extension`,
under a top-level `permissions: contents: read` (only the tag-gated release job opts back
into `contents: write`) and a per-ref `concurrency` group. The test job lints, type-checks,
tests with coverage, and dry-runs `version-bump.mjs` asserting no diff. The release job
refuses to publish unless the tag, `package.json` and `manifest.json` versions all agree.
`package-extension` builds the ZIP and fails unless `manifest.json` sits at its root.

## Testing

Jest + ts-jest + jsdom. **26 suites, 730 tests** (snapshot of `npx jest` on 2026-12-18 —
re-run it for the current count before quoting it; a parallel agent may be adding specs).

- `tests/unit/pipeline.spec.ts` (26) — `processYouTubeVideo` end-to-end
- `tests/unit/ai-providers.spec.ts` — all six `src/ai/*` clients + model-catalog invariants
- `tests/unit/plugin-data.spec.ts` — settings never overwrite history; clipboard intake
- `tests/unit/extension-playback.spec.ts` — runs the real content script in jsdom; hand-off URL
  carries the live playback position (ads / live / previews fall back to the URL `t`)
- `tests/unit/tier0-regressions.spec.ts` (24) — fixed-regression guard
- `tests/unit/validation.spec.ts` (22) — any-provider rule, key-format warnings, caps
- `tests/unit/youtube-modal-utils.spec.ts` (33) — batch parse/dedupe/cap, failure retry
- `tests/unit/obsidian-mock.spec.ts` — the shared Obsidian mock's own contract (incl. DOM
  helpers, `Scope`, workspace events)
- `tests/unit/video-data.spec.ts` — metadata path end to end: oEmbed (`fetch`) + watch page
  (`requestUrl` → real parser), every fallback, error mapping, real cache, cancel, 15s timeout,
  and the hand-off to the transcript service
- `tests/unit/base-modal.spec.ts` — `BaseModal` builders/markers/close cleanup and
  `ConfirmationModal` (button order, keys, a ✕ close resolves as Cancel)
- `tests/unit/obsidian-file.spec.ts` — note saving: path normalisation, dated folder, title →
  file name (fallback name, no dot-files), conflict decisions (scripted)
- `tests/unit/file-conflict.spec.ts` — the same save end to end through the REAL conflict
  dialog: overwrite / numbered copy / cancel / dismiss
- `tests/unit/settings-tab.spec.ts` — the real settings tab rendered under the mock: readiness
  badge, key entry/masking/Test, every control, prompt debounce, Clear Keys, export/import/reset
- `tests/unit/youtube-url-modal.spec.ts` — the real modal opened under the mock: theme,
  `Mod` bindings via `scope.trigger`, process / batch / cancel flows
- `tests/unit/http-errors.spec.ts` — `describeHttpFailure` rules, plus every provider client
  driven through real failed responses (key/billing links, quota, HF/Ollama specifics)
- `tests/unit/inline-styles.spec.ts` — guard: no `el.style` writes in `src/` (only `--ytc-*`
  custom properties), and every class/data hook the code toggles has a rule in `styles.css`
- `tests/unit/url-parity.spec.ts` (2) — plugin vs extension URL acceptance
- `tests/unit/secure-config.spec.ts` (23) — key resolution + legacy migration
- `tests/unit/services/youtube-page.spec.ts` (15) — player-response parsing
- `tests/unit/services/transcript-service.spec.ts` (8) — track selection + timedtext parsing
- `tests/unit/services/transcript-outcome.spec.ts` (26) — typed failures + innertube fallback
- `tests/unit/services/prompt-timestamps.spec.ts` (24) — minute markers, timestamp links,
  transcript index
- `tests/unit/services/memory-cache.spec.ts` (24) — TTL, LRU eviction (expired first),
  16 MiB byte budget + `estimateBytes`, metrics
- `tests/unit/services/ai-service.spec.ts` (12) — provider chain, model restore, fallback
- `tests/unit/services/url-handler.spec.ts` (22) — URL/protocol/file intake

Every module CLAUDE.md used to list as untested now has a spec; `base-modal.ts` and `dom.ts`
are at 100% lines. Unused helpers there were deleted rather than tested — do the same if you
find code with no callers.

**The Obsidian mock can host real UI.** `tests/setup.ts` installs Obsidian's DOM helpers
(`createEl`/`createDiv`/`addClass`/`empty`/`setText`/…, from `tests/__mocks__/obsidian-dom.ts`)
on jsdom; `Modal` has prototype `onOpen`/`onClose` and its own `MockScope` (`scope.trigger(mods,
key)` fires a binding; `Mod` is kept verbatim); `app.workspace` is an event hub (`on`/`offref`/
`trigger`/`listenerCount`). `Setting` renders live controls (`.setting-item` > name/desc/control) whose `onChange` /
`onClick` fire on user events (`input`/`change`/click), never on `setValue`; `PluginSettingTab`
has `containerEl` and prototype `display`/`hide`. So a modal or settings tab can be constructed
and driven directly.
The modal is single-instance — close every modal a spec opens.

## Gotchas

- `data.json` is gitignored (holds live API keys + processing history) — never commit it.
  `data.json.example` is the documented template.
- API keys are stored **plaintext** in `data.json` by design (standard Obsidian practice).
  Legacy obfuscated values from older versions are auto-migrated to plaintext on load.
  Env-var-only mode (`useEnvironmentVariables`, `YTC_*` prefix) keeps keys off disk.
- **Husky hooks are enforced** — pre-commit runs lint-staged + `type-check` + `jest`, pre-push
  runs `npm test`, and a failure blocks the operation. No `|| echo skipped` suppression.
- `main.js` is **gitignored/untracked** — it is a build artifact, published by CI on a `v*` tag.
- The transcript disk cache lives at `<vault>/.obsidian/plugins/youtube-to-note/cache/transcripts/`,
  is **off by default** (`persistTranscriptCache`), survives plugin reload, and is emptied by
  the `Clear transcript cache` command.
- `saveSettings` and `ProcessingHistoryService` both write the whole `data.json`; they share
  `withPluginDataLock`. Any new writer of plugin data must join that lock.
  If the history read fails, the service never writes its partial in-memory list over the
  file. The next `add()` retries the read, and a save made while history is still unread
  merges with the on-disk entries (`mergeHistory`). Only `clear()` replaces them.
- Known open/deferred items live in `AUDIT.md` (token streaming, TypeScript 5.3.3, extension verification on
  music.youtube.com). Fixed in earlier passes and no longer open: `/live/` URL intake
  (the validator has a `live` pattern — the extension still normalises to `watch?v=` for the
  other shapes), any-provider validation, the truncation-copy figures, and the extension
  observer lifecycle.
- Provider default models (`AI_MODELS` / `PROVIDER_MODEL_OPTIONS` in `src/ai/api.ts`) go
  stale: providers retire IDs on a schedule. Last verified against each provider's
  catalog / deprecations page on 2026-12-17. Gemini only attaches the YouTube video when the
  model is curated with `supportsAudioVideo` or matches `^gemini-N(.N)-(flash|pro)`.
- The innertube ANDROID client version is pinned as `INNERTUBE_ANDROID_CLIENT_VERSION` in
  `src/services/youtube-page.ts`. When YouTube eventually stops serving player responses to
  it, bump that constant — the warn log beside it says so.
