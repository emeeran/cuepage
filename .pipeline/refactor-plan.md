# Refactor Plan — dry run, 2026-09-09 (branch cleanup/pipeline-2026-09-09)

Three parallel audits (abstractions/dead-config, duplication/error-handling, comment/test
noise) over all 46 `src/` files and 16 test suites. Every candidate below was verified
against all read sites (src + tests + settings UI) before inclusion. Units are ordered by
confidence. Nothing here changes observable behavior unless marked ⚠️.

Estimated net effect if all safe units are applied: **−700 to −900 lines**, 0 behavior change.

---

## Unit A — error-handler.ts: delete the dead second framework (~200 lines)

**Files:** `src/services/error-handler.ts`, `src/types.ts`
**Before:** the file carries a complete parallel error-handling framework — `classifyError`,
`handleWithGuidance`, `withSyncErrorHandling`, `handleAPIError`, `createAPIError`,
`validateConfiguration`, `ErrorCategory`, `ErrorResult` — with **zero callers** in src, tests,
or extension. `handleAPIError`/`createAPIError` duplicate `BaseAIProvider.handleAPIError`
(`src/ai/base.ts:212-231`) and `formatHttpError`/`formatQuotaError` (`src/ai/error-utils.ts:97-151`);
the network keyword list duplicates `isNetworkFailure`. The `ErrorHandlerInterface`
(`src/types.ts:267-270`) has exactly one implementation, never instantiated — every call site
is static (`ErrorHandler.handle` at 18 sites).
**After:** keep only the live surface: `handle`, `handleEnhanced` (+`isQuotaError`,
`extractProviderName`, `handleQuotaError`), `createUserFriendlyError` (used by
`video-data.ts:173`, `main.ts:680`). Delete the dead statics, the instance forwarding methods,
and the interface.
**Risk:** none.

## Unit B — dead settings knobs and dead API surface (verified write-only / zero-caller)

**Files:** `src/types.ts`, `src/main.ts`, `src/settings-tab.ts`, `src/services/ai-service.ts`,
`src/services/modal-manager.ts`, `src/services/cache/memory-cache.ts`, `src/video-data.ts`,
`src/constants/video-optimization.ts`, `src/secure-config.ts`, `src/services/model-formatter.ts`
**Items (each verified to 0 read sites or 0 callers):**

1. `enableParallelProcessing` — toggle writes it, nothing reads it (types.ts:21)
2. `modelCacheTimestamps` — written at main.ts:409/432, settings-tab.ts:887; never read (types.ts:19)
3. `PROVIDER_MODEL_LIST_URLS`, `PROVIDER_MODEL_REGEX`, `API_LIMITS` — dead constants (ai/api.ts:238-262);
   the pre-`listModels()` scraping path
4. `free?: boolean` on `ProviderModelEntry` — header claims "for UI filtering"; no `.free` read exists (ai/api.ts:43)
5. `recommendedMaxTokens`, `temperatureHint` — 0 reads, across all 7 format entries (templates/format-config.ts:11-12)
6. `getSmartDefaultModelParameters`, `getSmartDefaultAutoFallback`, `getUserInsights`,
   `resetPreferences`, `exportPreferences`, `importPreferences` — 0 callers
   (user-preferences-service.ts:254-391), plus the ~11 preference fields only they read
7. `hasAvailableProviders`, `addProvider`, `removeProvider`, `getPerformanceMetrics` — 0 callers (ai-service.ts)
8. `CacheMetrics` accumulation + `getMetrics()` — write-only (memory-cache.ts:25-31,88-95)
9. `ModalState.pendingModalUrl`, `lastCallId` — never assigned; `getState()` 0 callers (modal-manager.ts:13-24)
10. `EnhancedVideoData.strategy`, `estimatedProcessingTime` — never set/read; `video-optimization.ts`
    exports only the interface feeding the dead field
11. `SecurityValidationResult` — exported, never referenced (secure-config.ts:32)
12. `isMultimodalModel`'s unused `provider` param (model-formatter.ts:129)
13. logger convenience wrappers `videoService`/`fileService`/`modal`/`performance` — 0 callers (logger.ts:166-180)
    **Risk:** none per item; note item B1/B5 shrink the settings surface — they are UI-visible
    removals of controls that currently do nothing (documented deferred items in AUDIT.md).

## Unit C — ⚠️ DECISION: `preferMultimodal` — wire it or remove it

**Files:** `src/types.ts:23`, `src/settings-tab.ts:548-549`, `src/ai/ollama.ts:99`, `src/main.ts:639`
The toggle is write-only. `AIService.process(images)` and `AIProvider.processWithImage?`
exist and are implemented (Ollama) but never dispatched — `main.ts:639` passes `undefined`.
AUDIT.md already defers this ("wire it into createRequestBody or remove the toggle").
**Options:** (a) remove toggle + dead multimodal path (~60 lines), or (b) leave for the
roadmap and only flag. Pipeline default without a decision: leave, flag in AUDIT.md.

## Unit D — duplicated provider plumbing → shared helpers on BaseAIProvider (~90 lines)

**Files:** `src/ai/base.ts`, `src/ai/groq.ts`, `src/ai/openrouter.ts`, `src/ai/gemini.ts`,
`src/ai/huggingface.ts`, `src/ai/ollama.ts`, `src/ai/error-utils.ts`

1. `listModels()` re-implements the same fetch→ok-check→json→map/filter tail 5× — extract
   `protected fetchModelIds(url, init, context, pick)` on `BaseAIProvider`.
2. groq/openrouter have near-identical 19-line `createRequestBody` + identical
   `choices[0].message.content` extraction — extract `openAIChatBody`/`extractOpenAIContent`.
3. Key-emptiness pre-flight triplicated (gemini:28, openrouter:51, huggingface:128) — extract
   `requireApiKey(message)`.
4. `extractRetryTime` is private in error-utils but re-typed in `formatOpenRouterError` and
   `formatHuggingFaceError` — export it.
   Per-provider error **copy** stays per-provider; only request plumbing is shared.
   **Risk:** none.

## Unit E — silent catches → log at minimum (12 sites, stated repo convention)

**Files:** `ai-service.ts:86,161,238`, `processing-history.ts:86,101`,
`user-preferences-service.ts:117,129`, `youtube-url-modal.ts:235`, `base-modal.ts:119,128`,
`main.ts:414,441` — bare `catch {}` with no log; none of these files imports `logger`.
Also: `ErrorHandler.handle` discards its `context` arg and logs nothing (error-handler.ts:137-141) —
make it log at debug so "log at minimum" holds at every call site.
**Risk:** none (additive logging).
**Sub-item E2:** main.ts:394-416/417-443 wrap `fetchLatestModels*` in try/catch fallbacks that
are unreachable — the service already catches internally and falls back to the static list
(ai-service.ts:155-163). Delete the dead wrapper catches.

## Unit F — small plain dedups, same-file

1. `formatDuration` (prompt-service.ts:726-735) re-implements `formatTimestamp` (:85-92) — delegate.
2. `obsidian-file.ts`: `createUniqueFile` has 0 callers and duplicates the 8-line unique-name
   loop of `openFileWithConfirmation` — delete it.
3. Hand-rolled abort/network classification in `ollama.ts:219-238`, `huggingface.ts:198-201`,
   `video-data.ts:281-289,297-314` — reuse `isTimeoutAbort`/`isNetworkFailure`/`createAbortSignal`
   from error-utils. ⚠️ slight: helpers are marginally narrower than the hand-rolled lists —
   apply only with a test asserting the classified cases still classify.

## Unit G — comment noise (~25 comments, delete/rewrite)

Verified list from the scan: logger.ts:85,90,183; error-handler.ts:347; url-handler.ts:391,395,
213,265,221,273,154,160 (keep :166, :208); base-modal.ts:32,40,79,215,219 (keep :29,:47);
confirmation-modal.ts:76; video-data.ts:280,284,289,298 (keep :278); main.ts:232,241;
user-preferences-service.ts:204,209,231,236,288,293; prompt-service.ts:254,272,321 (in-class
banners only — file-level banners stay); validation.ts:73 trailing tag; secure-config.ts:403,407.
All restate the adjacent code; every load-bearing why-comment in those files is kept.

## Unit H — low-value tests (~10 tests) + dead fixtures (~170 lines)

**Delete:** ai-service.spec.ts:52 (`toBeDefined`), :141 (duplicate of :57), :125, :133 (assert
a one-line assignment), url-handler.spec.ts:74, :78, :353 (constructor `toBeDefined` tests),
youtube-modal-utils.spec.ts:159 (asserts a constant equals its own literal),
obsidian-mock.spec.ts:78 (default-export surface guard — no consumer imports default).
**Sharpen, don't delete:** ai-service.spec.ts:108 (assert actual model names, not `length > 0`).
**Dead fixtures:** all 6 exports of `tests/fixtures/settings.fixtures.ts` (whole 118-line file),
`MOCK_API_RESPONSES` + `MOCK_TRANSCRIPTS` (video-data.fixtures.ts:25,77), 6 of 10 exports of
`tests/utils/test-helpers.ts` — all with zero call sites across 16 suites. Fix the stale
pointer in video-data.fixtures.ts:3-5 afterwards.
**Risk:** none; suite count drops accordingly (documented in commit).

---

## Not applied by pipeline (flagged for a human decision, per skill rules)

- **Unit C** (`preferMultimodal`) — needs wire-or-remove decision.
- Key-knowledge triplication (`secure-config.ts:195-199,288` + `settings-tab.ts:871-878` vs
  `validation.ts` KEY_FORMATS) — unifying regex strictness is a deliberate choice; a new
  provider key added to one table is silently wiped by reset today. Recommend unifying on
  `validation.ts` as single source, but that is a behavior-adjacent change — flag only.
- Local `extractVideoIdFromUrl` (url-handler.ts:14-16) vs `ValidationUtils.extractVideoId` —
  local copy misses two URL shapes; replacing changes which ids appear in one log field. Flag only.
- `withTimeout` exists twice (youtube-page.ts with signal, youtube-modal-utils.ts without) —
  merging couples a DOM module to a network module; intentionally left.
- Clipboard handled 4 ways + inline copy-flash duplicating `flashButtonLabel` —
  modal-internal UX polish, out of bloat scope; flag only.
