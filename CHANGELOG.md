# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

<!-- Shipped 2.3.0 on 2026-12-19. Next release: 2.4.0 (plugin + extension are versioned independently; see
     CONTRIBUTING.md for the release flow and extension/PUBLISH.md for the extension). -->

## [Unreleased]

## [2.3.1] - 2026-12-19

### Changed

- **AI requests go through Obsidian's `requestUrl`** instead of `fetch`, as the plugin guidelines ask.
  This also covers the settings tab's "Test key" buttons, which now time out after 15 s.
  `requestUrl` takes no abort signal, so a cancel or timeout rejects the run at once and drops
  the late reply. A run that was already cancelled sends nothing.
- **Preferences are kept per vault** through `App#loadLocalStorage`/`saveLocalStorage`. This
  covers the window's theme and last format, and which settings sections are open. Choices saved
  by 2.3.0 reset once. `minAppVersion` is now 1.8.7, the first release with that API.
- **Pop-out windows:** timers use `window.setTimeout` and DOM access uses `activeDocument`.
- **Copy error** uses only the Clipboard API; the deprecated `execCommand` fallback is gone.
- **Sliders:** before Obsidian 1.16 the settings sliders show their value next to them; 1.16+
  shows it inline itself.
- **Internals split up to meet the lint budgets** (functions ≤ 50 lines and complexity ≤ 10,
  files ≤ 500 lines), with no change in behaviour or markup:
    - the processing pipeline moved from `main.ts` to `src/pipeline/`;
    - the settings tab is in `src/settings/`;
    - the main window is in section modules next to `youtube-url-modal.ts`.

    Lint now reports one warning: the settings tab does not provide Obsidian 1.13's
    `getSettingDefinitions()`. That is deliberate, because providing it would replace the custom
    settings page.

### Fixed

- The settings menu's outside-click listener is now added and removed on the same document.

## [2.3.0] - 2026-12-19

First release prepared for Obsidian's community plugin directory.

### Added

- **Grey and Dark teal themes for the main window.** A Theme menu in its top corner offers
  Auto (follows Obsidian, as before), Light, Grey, Dark and Dark teal; a pick is remembered.
  Grey and Dark teal are the easy-on-the-eyes options — no pure white or black, body text
  around 12:1 contrast instead of 15–17:1, every pairing still WCAG AA. The menu replaces
  the ☀️/🌙 toggle. Button text on the accent colour now passes contrast in every theme
  (Light's teal is a shade deeper; Dark's buttons use dark text).

- **Videos without captions are transcribed from their audio.** When a video has no captions,
  or YouTube blocks or rate-limits the caption download (the "HTTP 429 Too Many Requests"
  that also stops yt-dlp), Gemini now transcribes the video verbatim with `[MM:SS]`
  timestamps, and the note is built from that transcript like any other. Google fetches the
  video, so your network's YouTube throttling does not apply. Transcriptions are cached like
  captions, a cut-off transcription is flagged, and the completion screen says the transcript
  came from the audio. New setting _Transcribe videos without captions_ (on; needs a Gemini key).
- **The video is not sent twice.** When Gemini made the transcript from the video, the
  summary request goes as text only: attaching the video again would re-spend hundreds of
  thousands of input tokens on the same audio, which right after a transcription tends to hit
  the free tier's per-minute quota. The prompt's watch-the-video instructions are dropped
  with it, so the model is not asked to describe what it cannot see.
- **Notes record where their transcript came from:** `transcript_source: captions |
auto-captions | gemini` in the frontmatter.

### Changed

- **Ready for the community plugin directory.** Lint now runs `eslint-plugin-obsidianmd`'s
  recommended rules — the ones the directory's automated review applies — from the repo root,
  and the code passes them with no errors:
    - The yt-dlp fallback loads Node's `child_process`/`fs`/`os`/`path` on first use and only in
      the desktop app, instead of at plugin load, which would have failed on mobile.
    - No `innerHTML`: buttons and the title icon are built as DOM.
    - Untyped YouTube and provider JSON is typed and checked instead of flowing through `any`.
    - Async click handlers log failures instead of leaving unhandled rejections.
    - Routine log lines go to `console.debug`, hidden by default; only warnings and errors
      show in the console.
    - The transcript cache uses the vault's configured config folder, not a hardcoded
      `.obsidian`.
    - "Clear Keys" confirms in the plugin's own dialog instead of the browser's `confirm()`.
    - A regex lookbehind (unsupported on iOS before 16.4) is gone.
    - `minAppVersion` is now 0.16.0, the oldest Obsidian with every API the plugin calls.
    - The README gains the **Disclosures** section the developer policies ask for: network use,
      accounts, and files outside the vault.
    - Releases are tagged `x.y.z`, without the `v` prefix, because Obsidian installs from the
      release whose tag equals the manifest version.
    - `lint-staged` was replaced by `nano-staged`, and `builtin-modules` by `node:module`.
- **A wider, simpler main window.** The modal is ~760px wide and fits on screen without
  scrolling. Format, Provider and Model sit side by side and are always visible (the
  "AI configuration" toggle and its panel are gone); instructions open from a small
  "＋ Add instructions" link. The error is shown once, in a box that keeps its line breaks,
  with the step that failed marked in red — no longer repeated in the title, the link's
  status line and the progress text. Retry and Copy error are small inline buttons, and the
  main button says "Create note". After a note is saved, "New" replaces it instead of
  sitting next to it.
- **No more notes guessed from the title and description.** A video with no usable transcript
  used to produce a "metadata-only" note, in which the model could only invent what the video
  said. The run now stops with one message that says why captions were missing, why
  transcription did not help (no Gemini key, turned off, or its own error), and that no note
  was written. New setting _Require a transcript_ (on); turn it off for the old behaviour.

### Fixed

- **Cancelling before yt-dlp has started** is now honoured. Previously the cancel could be
  missed, and the run hung until yt-dlp's own timeout.

- **Long formats are no longer cut off by the 4,096-token default.** Every format used the
  same output limit, so an Article, Technical Analysis or Full Transcript often stopped
  mid-note. Formats whose structure needs more now raise the limit: Article and Technical
  Analysis to 8,192 tokens, 3C and Atom Notes to 6,144, and Full Transcript in step with
  the transcript, up to 16,384. A larger setting is never lowered. Full Transcript also
  caps the temperature at 0.2, so the AI keeps the speaker's words instead of paraphrasing.
- **A cut-off note says so.** When the AI stops at its output limit (every provider reports
  it), or a note lacks sections its format asks for, the run ends with a warning instead of
  a note that looks complete. The note is still saved. Custom prompts get only the cut-off
  warning, since they define their own sections.
- **Gemini no longer drops the rest of a reply that arrives in several parts.** Only the
  first part was kept.
- **No more "Not covered in the video." filler.** The shared rules told the AI to write that
  line for any section the video didn't cover, while the templates said to leave such parts
  out. Now rows, bullets and optional sections with nothing behind them are left out, and
  the line is kept only for a required section the video doesn't touch at all.
- **Gemini's video instruction no longer fights the format.** It asked for "comprehensive"
  analysis and transcription alongside, for example, Quick Notes' 300-word limit. It now
  only says what the attached video adds, and leaves length and structure to the format.

- **Processing history can no longer be wiped by one failed read.** If `data.json` could
  not be read at startup, history started empty and the next processed video saved that
  one-entry list over the real history on disk. A failed read is now retried before the next
  write, and a write made while history is still unread merges with what is on disk instead
  of replacing it. Clearing history still clears it.
- **Processing history no longer vanishes after a settings save.** Settings loaded a copy of
  the history at startup and wrote it back on every save, erasing entries recorded since —
  the duplicate warning and "Recent" list silently lost them. Settings now never carry the
  history key, and a save preserves whatever history is on disk.
- **"Open URL from clipboard" no longer falls through to `window.prompt`.** It used to prompt
  even after a clipboard URL had opened the modal; Electron doesn't support `prompt`, so users
  saw a spurious "No valid YouTube URL" notice. An empty clipboard now opens the modal for
  manual entry.
- **Retired default models replaced** (verified against provider catalogs 2026-12-17):
  Gemini now defaults to the auto-tracking `gemini-flash-lite-latest` alias, Groq
  `llama-3.3-70b-versatile` → `openai/gpt-oss-120b`, OpenRouter
  `google/gemini-2.5-flash-preview-05-20` → `google/gemini-3.5-flash`, Ollama Cloud
  `deepseek-v3.2` → `deepseek-v4.1-flash`. Curated lists pruned of shut-down IDs (Gemini
  1.5 / 2.0 and the 2.5 previews among them) and of OpenRouter-style `:free` IDs that had
  been put on the Gemini list.
- **A written note is always reported as a success.** Once the note is in the vault the run
  commits success + file path before any bookkeeping, so a late cancel or a failed history
  write can no longer turn it into a "cancelled"/failed result without its link. History write
  failures are now logged instead of silently swallowed.
- **Timestamp links no longer stack a second `t=`.** A URL that arrived with a start position
  (a share link, or the extension) produced links like `…&t=90&t=125`; YouTube honours the
  first, so every citation jumped to the same moment. Generated deep links now strip
  `t` / `start` / `time_continue` / `#t=` first; the `## Source` line keeps the URL as sent.
- **Extension: the playback position is actually carried** (the options page already said
  so). The hand-off reads the player's current time, skipping ads, live streams, hover
  previews and unloaded players (falling back to the URL's `t`). Ships in **extension
  2.1.0** (minor: new behavior).
- **Modal shortcuts work with Cmd on macOS.** `Ctrl+Enter`, `Ctrl+O`, `Ctrl+C` and
  `Ctrl+Shift+V` were bound to a literal Control key; they now use Obsidian's `Mod`
  (Cmd on macOS, Ctrl elsewhere).
- **The modal follows Obsidian's theme.** It always opened light; it now starts in
  Obsidian's current theme and follows a theme switch while open, until you pick one with
  the toggle. The toggle's icon now consistently shows the theme it switches to.
- **Dark-mode muted text meets WCAG AA** (`#6b7280` → `#9ca3af`: 3.0–3.7:1 → 5.8–7.0:1).
- **"Clear Keys" actually clears the keys.** It emptied the settings tab's private copy and
  then re-rendered from the plugin's settings, so every key came straight back and nothing
  was written — while the env-mode warning told users to use it to get keys off disk. It now
  saves the cleared settings (bypassing the "at least one provider" rule, which clearing
  must be allowed to break).
- **Notes are never saved under an invisible or mangled name.** A title that sanitised to
  nothing (`???`, an empty title) was saved as `.md`, and a title starting with a dot
  (`.hack//Sign`) as a dot-file — both hidden by Obsidian, so the note silently vanished.
  They now get a visible name (`Untitled YouTube note.md` / `hackSign.md`), and trailing dots
  are dropped (invalid on Windows). A numbered copy of a title containing `.md`
  (`Intro to .md files`) no longer becomes `Intro to  files.md (1).md`.
- **A blank output path saves into a dated folder at the vault root** instead of producing a
  `/`-rooted path (`/2026-12-17/…`). The settings tab never allows a blank path, but an import
  or a hand-edited `data.json` could.
- **The "all providers failed" notice is accurate.** A rate-limit message anywhere in the
  failure summary used to replace the whole notice with generic copy blaming one provider —
  dropping the retry time and every other provider's reason — and pinned it open with a
  Retry button that did nothing (it fired an event nothing listened for). The notice now
  shows each provider's message as written, without repeating the provider's name.
- **Ollama Cloud errors no longer give local-install advice.** A 404 told users to
  `ollama pull` a hosted model and a 401 to "check your Ollama instance"; they now say the
  model is not in the Ollama Cloud catalog / the API key is invalid.
- **The progress bar fills again.** Its width was written inline, and an inline style loses
  to the stylesheet's `width: 0% !important`, so the bar sat empty for every run. The same
  conflict hid the AI panel's accent border when expanded and the highlight after the model
  list refreshes. All three now work.
- **`Mod+O` no longer opens a note while the Open button is hidden.** After a batch that
  failed part-way, the shortcut silently opened the first note created; it now follows the
  button's visibility.
- **The in-memory cache evicts the least recently used entry, not the oldest one.** It used
  to evict in insertion order, so a transcript read moments ago could be dropped ahead of one
  nobody had touched in days. Reads and rewrites now count as use, expired entries are cleared
  before any live one is evicted, and an entry stored under an empty key can be evicted too.
- **The in-memory cache has a memory budget (16 MiB)**, not just an entry cap. Entries are
  sized by an estimate (strings at two bytes a character, segments included), and the least
  recently used are evicted to make room; a single value larger than the whole budget is not
  cached. Before, 100 of the longest transcripts could hold roughly 77 MB. `getMetrics()`
  now reports `bytes`.
- **Closing a confirmation dialog with the ✕ now counts as Cancel.** The Import and Reset
  confirmations only answered through their buttons or Enter/Escape; dismissing one left the
  settings action waiting forever. The first answer is final (closing after Confirm stays a
  Confirm).
- **The fallback thumbnail always exists.** When oEmbed fails, the thumbnail URL was built
  as `maxresdefault.jpg`, which YouTube only serves for 720p+ uploads — other videos showed a
  grey placeholder in the note. It is now `hqdefault.jpg`, which every video has (and which
  oEmbed itself returns).
- **Gemini 3.x models attach the YouTube video again.** The fallback capability check only
  matched `gemini-1.5`/`2.x`, so any uncurated 3.x model silently lost native video input.

### Changed

- **All static inline styles moved to `styles.css`** — 51 `el.style` writes across the URL
  modal and the settings tab became classes and `data-state` attributes (provider icon
  colours, validation banner, stage checklist, batch rows, error actions, …). The two values
  computed at runtime travel as CSS variables (`--ytc-progress`, `--ytc-menu-top/right`).
  Themes and CSS snippets can now restyle every part of the UI.

- **One source for provider error messages.** Every AI provider's failed request is now
  worded by a single formatter, so the same problem reads the same way everywhere:
    - every message leads with the provider's name and a colon ("Groq: Invalid or expired
      API key…", "Google Gemini: Rate limit reached. Retry in 7s…"), quota and rate-limit
      messages included;
    - auth failures link the provider's key page, out-of-credits errors its billing page;
    - usage limits are recognised whatever status they arrive with — a Gemini quota sent as
      HTTP 400 no longer says "check the model configuration";
    - Hugging Face 429s and 402s, and Ollama Cloud 429s, now say what happened instead of a
      bare "API error";
    - provider-specific advice is kept (gated Hugging Face models, model loading time,
      models the Hugging Face router does not serve, `ollama pull` for local Ollama), and
      Gemini still retries a too-large video attachment as text only.

- **ESLint 10 with a flat config.** `.eslintrc.js` (ESLint 8, end-of-life) is replaced by
  `eslint.config.mjs` on ESLint 10 and the unified `typescript-eslint` 8 package. The rule
  set is the same apart from formatting, which is now Prettier's alone: ESLint's deprecated
  stylistic rules, `max-len` included, are gone. The stricter recommended rules found and
  fixed 28 issues — re-thrown errors keep the original as `cause`, lazy getters use `??=`,
  unused `catch` bindings and four stale `eslint-disable` comments are gone. `npm run lint`
  no longer passes `--ext` (removed in flat config).

- **Fewer silent failures.** On top of the catch-logging already in place, a failed key
  **Test** now logs why (it used to throw the reason away), processing history that cannot
  be read is logged as an error, and benign cases (clipboard permission denied, preview
  fallback, section-state storage) log at debug level.

### Removed

- **The parallel error-formatting code.** The per-provider status ladders, `formatHttpError`,
  `formatHuggingFaceError`, `formatOpenRouterError` and Ollama's `throwIfOllamaError` are
  replaced by `describeHttpFailure`, along with seven unused message constants and the
  `.ytc-notice-retry` style.
- **Unused modal helpers.** `BaseModal` lost `createInput`, `setupKeyHandlers`, `focusElement`,
  `setEvents`, `confirmClose` and `showConfirmationModal`; `DOMUtils` lost `applyStyles`,
  `setupModalKeyHandlers` and its instance wrappers; `ModalEvents` went with them. None had
  a caller. No behaviour change.
- **The stale `ytc_api_keys_meta` localStorage entry** older versions left behind (field
  names and timestamps, never keys) is deleted on load.

### Tests

- **Prompt changes are visible in review.** The fully assembled prompt for every format is
  snapshotted (`prompt-snapshots.spec.ts`), with timestamp links, text-only providers, modes,
  user instructions and custom prompts stored as line diffs against each format's base prompt.
- **A prompt eval** (`npm run eval:prompts`) runs a fixed synthetic video through each format
  on a real provider and checks every note's structure: missing sections (including replies
  cut off at the token limit), the Quick Notes word limit, unfilled placeholders, copied
  example diagrams, preambles. Tests also check that each format's expected sections appear
  in its own template.

- **The Obsidian mock can now host real UI.** Obsidian's DOM helpers are shimmed onto jsdom
  (`tests/__mocks__/obsidian-dom.ts`), `Modal` gained a `Scope` and prototype
  `onOpen`/`onClose` (the old instance fields silently shadowed every subclass's `onOpen`),
  and `app.workspace` is a working event hub. The URL modal is now tested by opening it:
  1.7% → 71% line coverage.
- **The modal base class and the confirmation dialog are tested by opening them**
  (`base-modal.spec.ts`), and `video-data.spec.ts` now covers the hand-off to the
  transcript service (text-only result, failures → metadata-only, cancellation passes through).
- **The video metadata path is tested end to end** (`video-data.spec.ts`): oEmbed plus the
  watch-page scrape through the real parser, every oEmbed failure falling back to the page,
  the error a user sees when both fail, caching, cancellation and the 15s oEmbed timeout.
- **The settings tab is tested by rendering it.** The mock's `Setting` now renders live
  controls (text, textarea, toggle, dropdown, slider, buttons) and `PluginSettingTab` runs a
  subclass's `display()`; `settings-tab.spec.ts` drives every control. Coverage 3% → 92%;
  the global floor rises from 37% to 80% and `src/components/` from 7% to 68%.

## [2.2.0] - 2026-09-07

A second hardening pass over v2.1.0. IDs refer to the 2026-09-07 audit ledger
(`local/improvement-report-2026-09-07.md`, summarised in `AUDIT.md`).

### Added

- **Any provider unlocks the plugin.** An API key for _any_ of Gemini, Groq, OpenRouter,
  Hugging Face or Ollama Cloud is now sufficient — previously only Gemini or Groq counted, so
  an OpenRouter-only setup was refused outright. Environment-variable mode with a prefix
  qualifies too. _(H2.)_
- **"Environment variable prefix" settings field.** The prefix keys are read under
  (default `YTC`) was load-bearing but reachable only by hand-editing `data.json`; it now sits
  directly under the _Env Variables_ toggle. _(M12.)_
- **Real timestamp citations.** When _Include timestamp links_ is on, the transcript handed to
  the model carries an inline `[MM:SS]` marker at each minute boundary, so the times it cites
  are actual caption timings instead of plausible inventions. One marker per minute bounds the
  size cost. Complete Transcription's deterministic index is unchanged. _(H1.)_
- **Retry re-runs only what failed.** After a partial batch failure, 🔄 Retry seeds from the
  failed URLs and leaves notes that already saved alone, with a label saying how many are
  left ("Retry 3 failed"); 🔁 **Retry all** is a separate, explicit button. The successful
  notes stay visible above the error as clickable links. _(H4.)_
- **Batch guardrails.** Repeated videos in one paste are collapsed to a single run (first
  spelling wins), and a batch is capped at **50 URLs** — anything past that is counted and
  reported rather than silently queued as paid runs. _(M11.)_
- **A second modal is refused.** Opening the modal from the ribbon, a command or the clipboard
  while one is already open shows a Notice instead of stacking a second run.
- **Key-safe settings export.** 📤 Export strips every API key from the JSON, and 📥 Import
  takes a key from the file only when it carries a non-empty value — so a key-free export can
  never blank the keys already stored in `data.json`. _(H5.)_
- **Per-format prompt overrides are capped at 20,000 characters** (enforced by the textarea
  and re-checked as a validation error for imported or hand-edited values) **and saved on a
  500 ms debounce** instead of rewriting all of `data.json` on every keystroke. _(H6.)_
- **Live validation feedback in settings.** Errors and warnings render into an in-place banner
  and the header badge, and an invalid edit is not persisted. _(H2, M12.)_
- **CI hardening.** A per-ref `concurrency` group cancels superseded runs; a
  `package-extension` job builds the ZIP and fails unless `manifest.json` sits at its root;
  the release job verifies tag = `package.json` = `manifest.json` before publishing; and the
  test job dry-runs `version-bump.mjs` asserting it produces no diff. Top-level
  `permissions: contents: read`, with only the tag-gated release job opting into write.
  _(H7, M18.)_
- Test suite grew from **12 suites / 268 tests** to **16 suites / 408 tests** (snapshot of
  `npx jest` on 2026-09-07), adding `processYouTubeVideo` pipeline coverage, all six AI
  providers, the validation rules and the modal's batch helpers.

### Changed

- **Unusual key formats are warnings, not errors.** A key whose prefix does not match its
  provider is reported in a banner and never blocks a run — gateways, proxies and rotated
  formats are legitimate. The READY/SETUP badge follows the same any-provider rule. _(H2.)_
- **Every AI request is bounded at 60 seconds** (`REQUEST_TIMEOUT_MS`), so a hung provider can
  no longer pin a run. _(M2.)_
- **Generation parameters are per-request.** `maxTokens` and `temperature` travel on
  `AIRequestOptions` rather than mutating shared provider singletons, so two concurrent runs
  cannot clobber each other's settings.
- **YouTube fetches are bounded and cancellable.** Watch-page, caption and innertube requests
  run under a 15s `withTimeout` and honour the run's abort signal, which is now threaded
  through the metadata, transcript and save stages. _(M3.)_
- **Metadata survives an oEmbed outage.** Any oEmbed failure falls back to the watch-page
  scrape; only when both fail does the run error, and it surfaces the more descriptive of the
  two. _(M6.)_
- **The background transcript prefetch is gone.** It duplicated the pipeline's own fetch,
  unabortably, for every video under 30 minutes. _(M7.)_
- **The transcript disk cache is hardened.** Paths derive from the vault config directory that
  is actually written (previously a junk `<vault>/youtube-to-note/cache` could appear), writes
  go to a unique temp file before an atomic rename, entries are shape-validated on read so a
  malformed file is a miss rather than a crash, and the cache is pruned to **200 files**.
  _(M4.)_
- **Truncation warnings state the real numbers.** PromptService reports the trim it actually
  applied through an `onTruncated` callback, and the copy is derived from it — e.g. "trimmed
  to the first 120,000 of 145,000 characters for this format" — or the 150,000-character
  source ceiling when that is what fired. The stale hardcoded "100,000" is gone.
  _(M1, H1.)_
- **The extension's injected-button observer disarms itself** once the button sits on a stable
  URL, and is re-armed by `yt-navigate-finish` or a 1.5s watchdog — previously a body-wide
  `MutationObserver` ran six `querySelector`s per mutation batch for the life of the page.
  Retry chains are per navigation instead of sharing one budget. The zero-permission claim is
  unchanged. _(M15.)_
- **Styling moved toward Obsidian's guidelines.** Hardcoded colours became CSS variables, the
  shared modal family became CSS classes, and a mobile breakpoint was added to a plugin that
  declares `isDesktopOnly: false`. _(M14 — partially; 51 inline `style.*` writes remain.)_

### Fixed

- **Documentation no longer claims a caption-less video produces no note.** The behaviour has
  always been split: hard failures (restricted, private, unavailable) stop the run, while a
  video that merely has no captions still produces a metadata-only note with a warning.
  `README.md` and `USER_MANUAL.md` said otherwise. _(M16.)_
- **A leading `---` rule is no longer mistaken for frontmatter**, which had skipped the
  deterministic header and let `ai_provider:` be injected under a horizontal rule. The opening
  block must now look like YAML. _(H3.)_
- **`## Resources` / `## Source` are de-duplicated** case-insensitively, so a custom prompt can
  no longer produce two of either or suppress attribution. _(M5.)_
- **Modal interaction fixes.** `Enter` in the instructions textarea no longer starts a run, the
  copy-path shortcut yields to `Ctrl+C` with text selected, and every timer is tracked and
  cleared through one owner. _(M8.)_
- **The video preview no longer refires a bare `fetch` on every keystroke.** It goes through
  `requestUrl` under a 10s timeout with a monotonic token that drops stale answers.
  _(M10.)_
- **Dead modal options removed** (`defaultModel`, `defaultProvider` and friends were passed
  in and never read). _(M13.)_
- **`data.json` is no longer logged verbatim** at debug level — a redacted summary logs which
  credentials are set and the names, never the values, of everything else.
- **Server-controlled `statusText` is sanitized** on the Ollama and error-handler paths before
  it can reach a Notice.
- **The innertube ANDROID `clientVersion` is pinned and labelled** (`19.09.37`, with a warn log
  telling the next reader to bump it) and the caption `baseUrl` fetch is host-allowlisted, so
  the age-gate fallback degrades loudly instead of silently.
- **Release hygiene.** The changelog section for 2.1.0 actually exists, per-user session
  settings are untracked and gitignored, and lint-staged no longer has a glob that would
  prettier-format the generated `main.js`. _(H7, H8.)_

## [2.1.0] - 2026-09-07

### Added

- **Pipeline v2 options bag.** `processYouTubeVideo(url, options?)` accepts a
  `ProcessingOptions` object: `format`, `model`, `userInstructions`, an `onProgress` callback
  and an abort `signal`. Every outcome — success, failure, cancellation — comes back as a
  `ProcessingResult` instead of throwing.
- **Honest progress UI.** A stage checklist (📡 Metadata → 📝 Transcript → 🧠 AI → 💾 Save)
  driven by the pipeline itself, an elapsed timer, and a Cancel that aborts the in-flight
  provider request via `AIRequestOptions.signal`.
- **Multi-URL batch input.** Paste several YouTube URLs (spaces, commas, semicolons or new
  lines); they are processed sequentially with a per-URL summary
  (`✅ 4 created · ⚠️ 1 duplicate · ❌ 1 failed`) and per-note attribution.
- **Typed transcript failures.** `fetchTranscriptOutcome` reports _why_ a transcript is
  missing — restricted / private / unavailable / no-captions / network / unknown — and each
  reason gets its own Notice. Hard failures (restricted, private, unavailable) stop the run;
  a video that merely has no captions still produces a metadata-only note, with a warning.
- **Innertube fallback for restricted videos.** Age-restricted videos are retried once through
  YouTube's innertube ANDROID player endpoint (no API key, 15s timeout) before giving up.
- **Timestamp links** (`includeTimestamps`, default on). Key claims are cited as
  `[MM:SS](url&t=seconds)` deep links built from real caption timings; Complete Transcription
  gets a deterministic `## Timestamped Transcript` index generated from the same timings
  rather than reconstructed by the model.
- **Duplicate detection** (`warnOnDuplicates`, default on). A video that was processed before
  is flagged — with the date and a link to the earlier note — before any AI work is spent.
- **Provider attribution.** The completion screen shows which provider and model actually
  produced the note, plus which providers failed on the way (`↩️ Fell back from: …`).
- **Retry and Copy error** buttons on a failed run; Retry re-runs the exact submission
  (same URLs, format, model and instructions).
- **Per-format prompt overrides** (`customPrompts`). Each output format gets a settings editor;
  a non-empty value replaces that format's template body, blank keeps the built-in one.
  User instructions survive across runs with an explicit ✖ Clear button.
- **Transcript truncation warnings** surfaced in the completion UI.
- **Optional on-disk transcript cache** (`persistTranscriptCache`, default off). Transcripts
  persist under `<plugin dir>/cache/transcripts/` (7-day TTL, best-effort, desktop-only) so an
  Obsidian reload does not re-fetch YouTube.
- **New command:** `Clear transcript cache`.
- `CONTRIBUTING.md` and this `CHANGELOG.md`; `data.json.example` extended with the new keys.

### Changed

- **Prompt system overhauled.** Prompts now lead with the role + output contract and put
  metadata + transcript LAST, so the model's attention lands on the source material right
  before generation. Rules that were duplicated across per-mode base templates and all
  seven format templates are factored into one shared rules block, which gained guardrails:
  no code-fence wrapping, replace every bracketed placeholder, write "Not covered in the
  video." instead of inventing facts, handle `[transcript truncated]` honestly, and match
  the video's language. Mermaid skeletons are labelled as examples the model must replace.
  `complete-transcription` now restructures the supplied caption transcript faithfully
  instead of pretending to watch the video.
- **Notes are assembled deterministically.** YAML frontmatter, the video embed, the
  thumbnail and the `## Source` attribution are generated by the plugin _after_ the AI
  responds, from known-good values — the model can no longer mangle frontmatter, forge
  attribution, or waste tokens echoing structural markup (it is now told not to emit it).
- **Chrome extension requests zero permissions.** `permissions` and `host_permissions` are
  gone (`activeTab` included): the content script reads `location.href` itself and the service
  worker is a pure relay.
- **Extension page coverage.** Videos are recognised on `/watch`, `/shorts/`, `/embed/`,
  `/live/` and `music.youtube.com`; every URL is normalised to a canonical
  `https://www.youtube.com/watch?v=ID` because the plugin's validator does not accept every
  shape. The playback timestamp is preserved and all other parameters are dropped. Stale
  buttons are removed on SPA navigation, and the confirmation toast now says honestly that it
  only confirms the hand-off.
- **CI reworked.** Releases are tag-gated on `v*` and publish `main.js`, `manifest.json` and
  `styles.css` as release assets; `actions/upload-artifact` and `codecov/codecov-action` are on
  v4.
- **Release tooling restored.** `version-bump.mjs` is back (strict x.y.z validation, sorted
  `versions.json`), so `npm version x.y.z` updates `package.json`, `manifest.json` and
  `versions.json` in one step.
- `obsidian` pinned to `1.10.3` and `jest-environment-jsdom` to `^29.7.0` for reproducible CI.
- `main.js` is now an untracked build artifact (gitignored) rather than a committed file.
- README and user manual rewritten against the current code, including a settings reference
  that lists every key that actually exists.
- Test suite grew from 5 suites / 63 tests to **7 suites / 101 tests**, adding typed
  transcript outcomes, prompt timestamp logic, and prompt-template override coverage.

### Fixed

- **Git hooks no longer swallow failures.** `.husky/pre-commit` (lint-staged, type-check,
  jest) and `.husky/pre-push` (jest) exit non-zero and actually block. _(AUDIT blocker B1.)_
- **Modal timer leak closed.** The 100ms elapsed timer is cleared in `onClose`, so closing the
  modal mid-process no longer leaves an interval running against a destroyed DOM.
  _(AUDIT blocker B2.)_
- **Gemini key test no longer puts the key in the URL.** The settings "Test" button sends
  `x-goog-api-key` as a header, matching the production provider. _(AUDIT blocker B3.)_
- **`processWith` restores the provider's model** in a `finally`, so a one-off model override
  no longer leaks into later runs. _(AUDIT High.)_
- **`data.json` write race.** History and settings writes are serialized through
  `withPluginDataLock`, so neither can silently revert the other. _(AUDIT High.)_
- **`listModels()` timeouts.** All four providers bound their model-list requests at 15s via
  `BaseAIProvider.fetchWithTimeout`. _(AUDIT High.)_
- **Remote error text is sanitized** before it reaches a Notice in the Hugging Face, Gemini
  and error-handler paths — no more multi-line content injected by a hostile endpoint.
  _(AUDIT High.)_
- **Video title is escaped** before it is written into YAML frontmatter
  (`escapeYamlScalar`) and the iframe `title` attribute (`escapeHtmlAttr`), so a title
  containing `"` or `:` can no longer break frontmatter or the embed.
- **Plugin version is read from `manifest.json`** instead of a hardcoded `1.3.5` constant.
- **Protocol-handler hardening.** URLs longer than 2048 characters are rejected and only the
  extracted video id is logged — never the raw, attacker-controlled `params`.
- **`ensureDirectoryExists` rethrows** everything except "already exists", so permission and
  path failures reach the user.
- **Clipboard paste extracts URLs** out of surrounding prose instead of requiring the
  clipboard to contain nothing but a link.
- **`video-data.ts` background refresh no longer mutates** the result object already handed to
  the caller; it re-caches a copy. _(AUDIT High.)_

### Removed

- `trash2review/` and `.pipeline/` (the holding pen and the cleanup scaffolding, including the
  dead Express server that had been parked there).
- The `customTimeouts` setting — it was never read.
- The unused `PAGE_TIMEOUT_MS` / `CAPTION_TIMEOUT_MS` constants in `youtube-page.ts`.
- The hardcoded `PLUGIN_VERSION` constant in `main.ts`.
- `extension/chrome-extension/options.js` — an empty stub; the Options page is static HTML.
- The extension's hidden-iframe protocol hand-off, replaced by a top-level navigation
  (Chrome increasingly blocks subframe protocol launches).

### Security

- Extension manifest now declares **no permissions and no host permissions**; the privacy
  policy and the store notes were updated to match.
- API keys travel in request headers only — the last key-in-URL path (the settings Gemini
  test) is closed.
- Server-controlled error text is length-capped and stripped of newlines/control characters
  (`sanitizeRemoteMessage`) before it can reach an Obsidian Notice.
- Network-controlled video metadata is YAML- and HTML-attribute-escaped before it is written
  into generated notes.
- The `obsidian://` protocol handler bounds its input (2048 chars) and no longer logs raw
  parameters.
- API keys remain **plaintext in `data.json` by design** (standard Obsidian practice) —
  documented as an accepted risk in `AUDIT.md`; `YTC_*` environment variables are available if
  you want them off disk entirely.

[2.3.1]: https://github.com/emeeran/youtube-to-note/compare/2.3.0...2.3.1
[2.3.0]: https://github.com/emeeran/youtube-to-note/releases/tag/2.3.0
[2.2.0]: https://github.com/emeeran/youtube-to-note/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/emeeran/youtube-to-note/compare/v1.4.0...v2.1.0
[Unreleased]: https://github.com/emeeran/youtube-to-note/compare/2.3.1...HEAD
