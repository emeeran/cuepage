/**
 * Shared error formatting / message-sanitizing / request-signal utilities
 * for AI providers
 */

/** Hard timeout applied to auxiliary (model-list) requests. */
export const MODEL_LIST_TIMEOUT_MS = 15000;

/**
 * Hard timeout applied to generation (`process`) requests.
 *
 * Generative calls legitimately run long — a full video transcript can take a
 * while to analyze — so this is deliberately more generous than the model-list
 * ceiling. Without it a hung provider would pin the run (and its modal) forever.
 */
export const REQUEST_TIMEOUT_MS = 60000;

/**
 * Ceiling for a provider transcribing a whole video from its audio. Gemini ingests
 * the video before writing a word, and an hour of speech is ~12k output tokens, so
 * this sits far above {@link REQUEST_TIMEOUT_MS}. Cancelling still stops it at once.
 */
export const TRANSCRIPTION_TIMEOUT_MS = 10 * 60 * 1000;

type AbortSignalStatic = typeof AbortSignal & {
    any?: (signals: AbortSignal[]) => AbortSignal;
    timeout?: (ms: number) => AbortSignal;
};

/**
 * Sanitize a server-controlled message before embedding it in a thrown Error
 * (which may be rendered to the user). Caps length and strips newlines /
 * control characters so a malicious endpoint cannot push arbitrary multi-line
 * content into Obsidian notices.
 */
export function sanitizeRemoteMessage(message: unknown, maxLength = 200): string {
    if (typeof message !== 'string') return '';
    return message
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/[^\x20-\x7E]/g, '')
        .slice(0, maxLength)
        .trim();
}

/**
 * Build the AbortSignal for an outbound request.
 *
 * Combines an optional hard timeout with an optional caller-supplied signal so
 * either one can cancel the request. Returns `undefined` when neither is
 * requested, which leaves the fetch's behavior untouched.
 */
export function createAbortSignal(options: { timeoutMs?: number; signal?: AbortSignal } = {}): AbortSignal | undefined {
    const timeoutSignal =
        options.timeoutMs && options.timeoutMs > 0 ? createTimeoutSignal(options.timeoutMs) : undefined;

    if (!options.signal) return timeoutSignal;
    if (!timeoutSignal) return options.signal;

    const signalStatic = AbortSignal as AbortSignalStatic;
    if (typeof signalStatic.any === 'function') {
        return signalStatic.any([options.signal, timeoutSignal]);
    }
    return combineSignalsWithTimer(options.signal, options.timeoutMs);
}

/** Let a timer fire without holding the process open, where the runtime supports `unref`. */
function unrefTimer(timer: number): void {
    const maybeUnref = (timer as unknown as { unref?: () => void }).unref;
    if (typeof maybeUnref === 'function') maybeUnref.call(timer);
}

/**
 * A signal that aborts after `timeoutMs`. Uses `AbortSignal.timeout` when present;
 * otherwise builds the abort from a timer, because falling through would leave the
 * request with NO timeout at all.
 */
function createTimeoutSignal(timeoutMs: number): AbortSignal {
    const signalStatic = AbortSignal as AbortSignalStatic;
    if (typeof signalStatic.timeout === 'function') return signalStatic.timeout(timeoutMs);
    const controller = new AbortController();
    unrefTimer(window.setTimeout(() => controller.abort(), timeoutMs));
    return controller.signal;
}

/**
 * Older runtimes without AbortSignal.any: wire both sources onto one controller.
 * A caller signal that is ALREADY aborted must abort the combined signal
 * synchronously, since not every runtime retro-fires abort listeners added after
 * the fact.
 */
function combineSignalsWithTimer(callerSignal: AbortSignal, timeoutMs: number | undefined): AbortSignal {
    const controller = new AbortController();
    if (callerSignal.aborted) {
        controller.abort();
    } else {
        callerSignal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    unrefTimer(window.setTimeout(() => controller.abort(), timeoutMs));
    return controller.signal;
}

/** True when a thrown value is the abort produced by a request timeout. */
export function isTimeoutAbort(error: unknown): boolean {
    if (!error) return false;
    const name = (error as { name?: unknown }).name;
    return name === 'TimeoutError' || name === 'AbortError';
}

/**
 * ─── Provider HTTP failures → one user-facing message ────────────────────────
 *
 * Every provider funnels a non-2xx response through {@link describeHttpFailure}
 * (via `BaseAIProvider.handleAPIError`). The shared rules give each status one
 * consistent sentence; a provider adds only what is genuinely its own — a link
 * to its key or billing page, a model-loading wait — as {@link HttpErrorCopy}.
 * Server text is sanitized before it is read or embedded.
 */

/** What a provider adds on top of the shared rules. */
export interface HttpErrorCopy {
    /** Where the user manages keys, appended to auth failures (e.g. `openrouter.ai/keys`). */
    keysUrl?: string;
    /** Where the user adds credits / a plan, appended to 402s. */
    billingUrl?: string;
    /**
     * Per-status overrides. Return a message to use it, or `undefined` to fall
     * through to the shared rules. Overrides run before quota detection.
     */
    status?: Partial<Record<number, (failure: HttpFailure) => string | undefined>>;
    /** Runs for every status before anything else (e.g. a known endpoint-moved message). */
    any?: (failure: HttpFailure) => string | undefined;
}

/** A failed response, reduced to what the formatter needs. */
export interface HttpFailure {
    provider: string;
    status: number;
    /** Sanitized server message ('' when the body had none). */
    remoteMessage: string;
    /** Parsed JSON body, or null. For overrides that need a structured field. */
    body: unknown;
}

/**
 * Pull the human-readable message out of the error body shapes providers use:
 * `{ error: { message } }` (OpenAI-style, Gemini), `{ error: "…" }` (Hugging
 * Face, Ollama), `{ message }`, `{ detail }`. Sanitized; '' when none.
 */
export function extractRemoteMessage(body: unknown): string {
    if (!body || typeof body !== 'object') return '';
    const record = body as Record<string, unknown>;
    const error = record.error;
    const candidate =
        (error && typeof error === 'object' ? (error as Record<string, unknown>).message : error) ??
        record.message ??
        record.detail;
    return sanitizeRemoteMessage(candidate);
}

const QUOTA_PATTERN =
    /quota|rate.?limit|too many requests|resource.?exhausted|free.?tier|limit: 0|requests per (minute|second)|tokens per (minute|second)|insufficient (credits|balance)|credits? (exhausted|exceeded)|billing/i;

/** True when a server message is about usage limits, whatever status it came with. */
export function isQuotaMessage(message: string): boolean {
    return QUOTA_PATTERN.test(message);
}

const CREDITS_PATTERN = /insufficient (credits|balance)|credits? (exhausted|exceeded)|billing|payment required/i;

/** `: <detail>` when the server said something, '' otherwise. */
const detailOf = (failure: HttpFailure): string => (failure.remoteMessage ? `: ${failure.remoteMessage}` : '');

/** Fixed one-line messages for the statuses that need no per-call detail. */
const STATUS_MESSAGES: Partial<Record<number, (failure: HttpFailure, copy: HttpErrorCopy) => string>> = {
    400: failure => `${failure.provider}: Invalid request${detailOf(failure)}. Check the model configuration.`,
    401: (failure, copy) =>
        `${failure.provider}: Invalid or expired API key. Check it in the plugin settings${
            copy.keysUrl ? ` or at ${copy.keysUrl}` : ''
        }.`,
    403: failure => `${failure.provider}: Access denied. Your API key may not have access to this model.`,
    404: failure => `${failure.provider}: Model not found. Check the model name.`,
};

/** Statuses that all mean "the service is down, try again". */
const UNAVAILABLE_STATUSES = new Set([500, 502, 503, 504]);

/** Message for a 402 or a credits-shaped body. */
function outOfCreditsMessage(provider: string, copy: HttpErrorCopy): string {
    return `${provider}: Out of credits, or this model needs a paid plan.${
        copy.billingUrl ? ` Add credits at ${copy.billingUrl}.` : ''
    }`;
}

/** Shared per-status wording, once overrides, credits and quota rules have passed. */
function statusMessage(failure: HttpFailure, copy: HttpErrorCopy): string {
    const { provider, status } = failure;
    const fixed = STATUS_MESSAGES[status];
    if (fixed) return fixed(failure, copy);
    if (UNAVAILABLE_STATUSES.has(status)) {
        return `${provider}: Service temporarily unavailable (HTTP ${status}). Try again shortly.`;
    }
    return `${provider}: Request failed (HTTP ${status})${detailOf(failure)}.`;
}

/**
 * Credits and usage-limit messages, which win over the status. A 401 is always
 * the key and a 404 always the model, whatever the body says, so those two never
 * read the body. `undefined` when neither rule applies.
 */
function creditsOrQuotaMessage(failure: HttpFailure, copy: HttpErrorCopy): string | undefined {
    const { provider, status, remoteMessage } = failure;
    const readBody = status !== 401 && status !== 404;

    if (status === 402 || (readBody && CREDITS_PATTERN.test(remoteMessage))) {
        return outOfCreditsMessage(provider, copy);
    }

    // Usage limits read the same wherever they surface (429, 403, even 400).
    if (status === 429 || (readBody && isQuotaMessage(remoteMessage))) {
        return formatQuotaError(remoteMessage, provider);
    }
    return undefined;
}

/** Build the message for a failed provider response. */
export function describeHttpFailure(failure: HttpFailure, copy: HttpErrorCopy = {}): string {
    const custom = copy.any?.(failure) ?? copy.status?.[failure.status]?.(failure);
    if (custom) return custom;
    return creditsOrQuotaMessage(failure, copy) ?? statusMessage(failure, copy);
}

/**
 * Extract retry time from error message
 */
export function extractRetryTime(message: string): string {
    const patterns = [/retry in ([\d.]+)s/i, /retry in ([\d.]+) seconds?/i, /(\d+)\s*seconds?/i];

    for (const pattern of patterns) {
        const match = message.match(pattern);
        if (match?.[1]) {
            return ` Retry in ${Math.ceil(parseFloat(match[1]))}s.`;
        }
    }
    return '';
}

/** Quota wording by the server-message fragments that trigger it, most specific first. */
const QUOTA_RULES: Array<{ fragments: string[]; message: (retryInfo: string) => string }> = [
    {
        // Free tier quota exhausted
        fragments: ['free tier', 'free_tier', 'limit: 0'],
        message: retry => `Free tier quota exhausted.${retry} Upgrade your plan or wait for quota reset.`,
    },
    {
        // Rate limiting (tokens per minute/second)
        fragments: ['tokens per minute', 'tokens per second'],
        message: retry => `Rate limit reached.${retry} Try a shorter video or wait.`,
    },
    {
        // Request rate limiting
        fragments: ['requests per minute', 'requests per second'],
        message: retry => `Request limit reached.${retry}`,
    },
    {
        // General quota exceeded
        fragments: ['quota exceeded', 'quota'],
        message: retry => `API quota exceeded.${retry} Check your usage.`,
    },
    {
        // Generic rate limit
        fragments: ['rate limit'],
        message: retry => `Rate limit reached.${retry} Wait a moment before retrying.`,
    },
];

/**
 * Format quota/limit errors consistently across providers
 */
export function formatQuotaError(rawMessage: string, provider: string): string {
    const retryInfo = extractRetryTime(rawMessage);
    const lowerMessage = rawMessage.toLowerCase();
    // First matching rule wins, so the order is the precedence.
    const rule = QUOTA_RULES.find(candidate => candidate.fragments.some(fragment => lowerMessage.includes(fragment)));
    return `${provider}: ${rule ? rule.message(retryInfo) : `API limit reached.${retryInfo}`}`;
}

/**
 * True when a server message says the request exceeded the model's input-token
 * budget (e.g. Gemini's 400 "The input token count exceeds the maximum number
 * of tokens allowed N"). Used to degrade a media-carrying request to text-only.
 */
export function isInputTokenOverflow(message: string): boolean {
    const lowered = message.toLowerCase();
    return lowered.includes('input token count exceeds') || lowered.includes('maximum number of tokens');
}

/** Host of a request URL, for error copy; the raw string when it cannot be parsed. */
export function describeEndpointHost(url: string): string {
    try {
        return new URL(url).host;
    } catch {
        return url;
    }
}

/**
 * True for a genuine connection-level failure — the browser's raw
 * "Failed to fetch" TypeError, a DNS miss, a refused socket. Never true for
 * aborts/timeouts (those keep their own wording) or for HTTP status errors.
 */
export function isNetworkFailure(error: unknown): boolean {
    if (!(error instanceof Error) || isTimeoutAbort(error)) return false;
    const lowered = error.message.toLowerCase();
    return [
        'failed to fetch',
        'network error',
        'networkerror',
        'load failed',
        'econnrefused',
        'enotfound',
        'econnreset',
        'fetch failed',
        'net::err_', // Electron's network errors, as `requestUrl` reports them
    ].some(fragment => lowered.includes(fragment));
}
