import { requestUrl } from 'obsidian';

/**
 * Provider HTTP on Obsidian's `requestUrl` (CORS-free on desktop and mobile),
 * with the slice of the `fetch` contract the AI clients rely on: a non-2xx
 * status resolves (it never throws), and the body is read through `json()` /
 * `text()`.
 *
 * `requestUrl` takes no AbortSignal, so cancellation and timeouts race the
 * request: when `signal` aborts, the promise rejects at once with the signal's
 * reason (`AbortError` for a cancel, `TimeoutError` for `AbortSignal.timeout`),
 * the same errors `fetch` raises. The request itself finishes in the
 * background and its result is dropped.
 */

export interface HttpRequest {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
}

export interface HttpResponse {
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
    text(): Promise<string>;
}

/** The error an aborted signal stands for, named like `fetch`'s (`AbortError` / `TimeoutError`). */
function abortError(signal: AbortSignal): Error {
    const reason: unknown = signal.reason;
    if (reason instanceof Error) return reason;
    const name =
        reason !== null && typeof reason === 'object' && typeof (reason as { name?: unknown }).name === 'string'
            ? (reason as { name: string }).name
            : 'AbortError';
    return Object.assign(new Error('The operation was aborted.'), { name });
}

/** Settle with `work`, unless `signal` aborts first. */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (!signal) return work;
    if (signal.aborted) return Promise.reject(abortError(signal));
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(abortError(signal));
        signal.addEventListener('abort', onAbort, { once: true });
        work.then(
            value => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            },
            (error: unknown) => {
                signal.removeEventListener('abort', onAbort);
                reject(error instanceof Error ? error : new Error(String(error)));
            },
        );
    });
}

export async function httpRequest(url: string, init: HttpRequest = {}): Promise<HttpResponse> {
    // Already cancelled: send nothing.
    if (init.signal?.aborted) throw abortError(init.signal);
    const response = await raceAbort(
        requestUrl({
            url,
            method: init.method ?? 'GET',
            headers: init.headers,
            body: init.body,
            throw: false,
        }),
        init.signal,
    );
    return {
        ok: response.status >= 200 && response.status < 300,
        status: response.status,
        // `json` is a getter that throws on a non-JSON body — the same rejection `fetch` gives.
        json: () => Promise.resolve().then(() => response.json as unknown),
        text: () => Promise.resolve(response.text),
    };
}
