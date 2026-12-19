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
    const signalStatic = AbortSignal as AbortSignalStatic;
    let timeoutSignal: AbortSignal | undefined;
    if (options.timeoutMs && options.timeoutMs > 0) {
        if (typeof signalStatic.timeout === 'function') {
            timeoutSignal = signalStatic.timeout(options.timeoutMs);
        } else {
            // No AbortSignal.timeout on this runtime: falling through would
            // leave the request with NO timeout at all. Build the abort from
            // a timer instead (unref'd so it never holds the process).
            const controller = new AbortController();
            const timer = window.setTimeout(() => controller.abort(), options.timeoutMs);
            const maybeUnref = (timer as { unref?: () => void }).unref;
            if (typeof maybeUnref === 'function') maybeUnref.call(timer);
            timeoutSignal = controller.signal;
        }
    }

    if (!options.signal) return timeoutSignal;
    if (!timeoutSignal) return options.signal;

    if (typeof signalStatic.any === 'function') {
        return signalStatic.any([options.signal, timeoutSignal]);
    }

    // Older runtimes without AbortSignal.any: wire both sources onto one
    // controller. A caller signal that is ALREADY aborted must abort the
    // combined signal synchronously — not every runtime retro-fires abort
    // listeners added after the fact. The fallback timer is unref'd so it
    // never holds the process.
    const controller = new AbortController();
    const forwardAbort = () => controller.abort();
    if (options.signal.aborted) {
        controller.abort();
    } else {
        options.signal.addEventListener('abort', forwardAbort, { once: true });
    }
    const timer = window.setTimeout(() => controller.abort(), options.timeoutMs);
    const cancellable = timer as unknown as { unref?: () => void };
    if (typeof cancellable.unref === 'function') {
        cancellable.unref();
    }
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

/** Build the message for a failed provider response. */
export function describeHttpFailure(failure: HttpFailure, copy: HttpErrorCopy = {}): string {
    const { provider, status, remoteMessage } = failure;

    const custom = copy.any?.(failure) ?? copy.status?.[status]?.(failure);
    if (custom) return custom;

    // A 401 is always the key and a 404 always the model, whatever the body says;
    // everywhere else a usage-limit message wins over the status.
    const readBody = status !== 401 && status !== 404;

    const outOfCredits = (): string =>
        `${provider}: Out of credits, or this model needs a paid plan.${
            copy.billingUrl ? ` Add credits at ${copy.billingUrl}.` : ''
        }`;
    if (status === 402 || (readBody && CREDITS_PATTERN.test(remoteMessage))) {
        return outOfCredits();
    }

    // Usage limits read the same wherever they surface (429, 403, even 400).
    if (status === 429 || (readBody && isQuotaMessage(remoteMessage))) {
        return formatQuotaError(remoteMessage, provider);
    }

    switch (status) {
        case 400:
            return `${provider}: Invalid request${detailOf(failure)}. Check the model configuration.`;
        case 401:
            return `${provider}: Invalid or expired API key. Check it in the plugin settings${
                copy.keysUrl ? ` or at ${copy.keysUrl}` : ''
            }.`;
        case 403:
            return `${provider}: Access denied. Your API key may not have access to this model.`;
        case 404:
            return `${provider}: Model not found. Check the model name.`;
        case 500:
        case 502:
        case 503:
        case 504:
            return `${provider}: Service temporarily unavailable (HTTP ${status}). Try again shortly.`;
        default:
            return `${provider}: Request failed (HTTP ${status})${detailOf(failure)}.`;
    }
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

/**
 * Format quota/limit errors consistently across providers
 */
export function formatQuotaError(rawMessage: string, provider: string): string {
    const retryInfo = extractRetryTime(rawMessage);
    const lowerMessage = rawMessage.toLowerCase();

    // Free tier quota exhausted
    if (lowerMessage.includes('free tier') || lowerMessage.includes('free_tier') || lowerMessage.includes('limit: 0')) {
        return `${provider}: Free tier quota exhausted.${retryInfo} Upgrade your plan or wait for quota reset.`;
    }

    // Rate limiting (tokens per minute/second)
    if (lowerMessage.includes('tokens per minute') || lowerMessage.includes('tokens per second')) {
        return `${provider}: Rate limit reached.${retryInfo} Try a shorter video or wait.`;
    }

    // Request rate limiting
    if (lowerMessage.includes('requests per minute') || lowerMessage.includes('requests per second')) {
        return `${provider}: Request limit reached.${retryInfo}`;
    }

    // General quota exceeded
    if (lowerMessage.includes('quota exceeded') || lowerMessage.includes('quota')) {
        return `${provider}: API quota exceeded.${retryInfo} Check your usage.`;
    }

    // Generic rate limit
    if (lowerMessage.includes('rate limit')) {
        return `${provider}: Rate limit reached.${retryInfo} Wait a moment before retrying.`;
    }

    return `${provider}: API limit reached.${retryInfo}`;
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
