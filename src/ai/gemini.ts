import { API_ENDPOINTS, AI_MODELS, PROVIDER_MODEL_OPTIONS } from '../constants/index';
import { BaseAIProvider } from './base';
import { MESSAGES } from '../constants/index';
import type { AIRequestOptions } from '../types';
import type { GeminiRequestBody, GeminiResponse } from '../types/api-responses';
import type { ProviderModelEntry } from '../constants/index';
import { describeHttpFailure, extractRemoteMessage, isInputTokenOverflow, type HttpErrorCopy } from './error-utils';

/**
 * Google Gemini AI provider implementation
 */

/** True when any content part carries a fileData attachment (YouTube video or gs:// media). */
function hasMediaFileData(body: GeminiRequestBody): boolean {
    return (body?.contents ?? []).some(content => (content?.parts ?? []).some(part => Boolean(part.fileData)));
}

/**
 * Media-carrying requests spend minutes inside Google's server-side video
 * ingestion before the API answers — a 1-hour video took ~67s to come back
 * with its token-overflow 400, past the shared 60s text budget. Media requests
 * get their own, larger window; the text-only degrade below still uses the
 * normal budget.
 */
const MEDIA_INGEST_TIMEOUT_MS = 150_000;

/** Matches the timeout error `fetchGeneration` throws when that window expires. */
const REQUEST_TIMEOUT_MESSAGE = /request timed out after \d+ms/;

export class GeminiProvider extends BaseAIProvider {
    readonly name = 'Google Gemini';
    protected readonly httpErrorCopy: HttpErrorCopy = { keysUrl: 'aistudio.google.com/apikey' };

    constructor(apiKey: string, model?: string, timeout?: number) {
        super(apiKey, model ?? AI_MODELS.GEMINI, timeout);
    }

    async process(prompt: string, options?: AIRequestOptions): Promise<string> {
        try {
            this.requireApiKey(MESSAGES.ERRORS.GEMINI_INVALID_KEY);

            const endpoint = `${API_ENDPOINTS.GEMINI_BASE}/${this.model}:generateContent`;
            let body = this.createRequestBody(prompt, options);
            const mediaAttached = hasMediaFileData(body);

            let response: Response;
            try {
                response = await this.fetchGeneration(
                    endpoint,
                    this.generationRequest(body),
                    options,
                    mediaAttached ? MEDIA_INGEST_TIMEOUT_MS : undefined,
                );
            } catch (error) {
                // Ingestion of a very long video can outlast even the raised
                // window. When the video attachment is what made the request
                // heavy, degrade to the transcript text immediately — the same
                // recovery as the input-token-overflow retry below — instead of
                // failing the provider. Caller cancellation stays untouched.
                const timedOut = error instanceof Error && REQUEST_TIMEOUT_MESSAGE.test(error.message);
                if (!mediaAttached || options?.signal?.aborted === true || !timedOut) throw error;
                // eslint-disable-next-line no-console -- providers have no injected logger
                console.warn(
                    `[YouTube-to-Note] Gemini video ingestion timed out for ${this.model} — ` +
                        'retrying with the transcript text only.',
                );
                body = this.baseRequestBody(prompt, options);
                response = await this.fetchGeneration(endpoint, this.generationRequest(body), options);
            }

            // A 400 caused by the attached video exceeding the model's input-token
            // budget is retried once without the media: the transcript text alone
            // sits far below the cap, so the note can still be produced.
            for (let attempt = 1; attempt <= 2; attempt++) {
                if (response.status !== 400) break;
                const errorData = await this.safeJsonParse(response);
                const remoteMessage = extractRemoteMessage(errorData);
                if (attempt === 2 || !hasMediaFileData(body) || !isInputTokenOverflow(remoteMessage)) {
                    // The body is already read, so describe this 400 from what was parsed.
                    throw new Error(
                        describeHttpFailure(
                            { provider: this.name, status: 400, remoteMessage, body: errorData },
                            this.httpErrorCopy,
                        ),
                    );
                }
                if (options?.signal?.aborted) {
                    throw new Error('Request cancelled.');
                }
                // eslint-disable-next-line no-console -- providers have no injected logger
                console.warn(
                    `[YouTube-to-Note] Gemini rejected the video attachment (input token limit) for ${this.model} — ` +
                        'retrying with the transcript text only.',
                );
                body = this.baseRequestBody(prompt, options);
                response = await this.fetchGeneration(endpoint, this.generationRequest(body), options);
            }

            await this.handleAPIError(response);

            const data = (await response.json()) as GeminiResponse;

            // Enhanced response validation
            if (!data.candidates?.length) {
                throw new Error('No response candidates returned from Gemini API');
            }

            if (data.candidates[0]!.finishReason === 'SAFETY') {
                throw new Error('Response blocked by Gemini safety filters. Try rephrasing.');
            }

            if (
                !this.validateResponse(data as unknown as Record<string, unknown>, [
                    'candidates',
                    '0',
                    'content',
                    'parts',
                    '0',
                    'text',
                ])
            ) {
                throw new Error('Invalid response format from Gemini API');
            }

            this.reportFinishReason(data.candidates[0]?.finishReason, options);

            return this.extractContent(data as unknown as Record<string, unknown>);
        } catch (error) {
            if (error instanceof Error) {
                throw error;
            }
            throw new Error(`Gemini processing failed: ${error}`, { cause: error });
        }
    }

    protected createHeaders(): Record<string, string> {
        return {
            'Content-Type': 'application/json',
            // Send the key via header rather than the URL query string, where it
            // can leak into logs / referers.
            'x-goog-api-key': this.apiKey,
        };
    }

    /** Generation request for a ready-made body (POST + key header + JSON). */
    private generationRequest(body: GeminiRequestBody): RequestInit {
        return {
            method: 'POST',
            headers: this.createHeaders(),
            body: JSON.stringify(body),
        };
    }

    /** Plain text-only body: the prompt plus this request's generation params. */
    private baseRequestBody(prompt: string, options?: AIRequestOptions): GeminiRequestBody {
        return {
            contents: [
                {
                    parts: [{ text: prompt }],
                },
            ],
            generationConfig: {
                temperature: this.effectiveTemperature(options),
                maxOutputTokens: this.effectiveMaxTokens(options),
                candidateCount: 1,
            },
        };
    }

    // eslint-disable-next-line max-lines-per-function
    protected createRequestBody(prompt: string, options?: AIRequestOptions): any {
        // Detect YouTube prompts by scanning for common markers instead of brittle literals
        const normalizedPrompt = prompt.toLowerCase();
        const isVideoAnalysis =
            normalizedPrompt.includes('youtube video') ||
            normalizedPrompt.includes('youtu.be/') ||
            normalizedPrompt.includes('youtube.com/');

        const baseConfig: GeminiRequestBody = this.baseRequestBody(prompt, options);

        // Enable multimodal analysis for YouTube videos only when the chosen Gemini model
        // is known to support audio/video input. We both attach the video as a `fileData`
        // part (so Gemini ingests the actual YouTube video) and add a system instruction.
        if (isVideoAnalysis) {
            const currentModelName = String(this.model ?? '').toLowerCase();
            const modelSupportsAudioVideo =
                (PROVIDER_MODEL_OPTIONS['Google Gemini'] ?? ([] as ProviderModelEntry[])).some(m => {
                    const name = typeof m === 'string' ? m : (m?.name ?? '');
                    return (
                        String(name).toLowerCase() === currentModelName &&
                        (typeof m === 'string' ? false : Boolean(m.supportsAudioVideo))
                    );
                }) || /^gemini-\d+(\.\d+)?-(flash|pro)/.test(currentModelName);

            const videoConfig: GeminiRequestBody & {
                systemInstruction: { parts: Array<{ text: string }> };
            } = {
                ...baseConfig,
                systemInstruction: {
                    parts: [
                        {
                            // Says what the attached video adds, and nothing about
                            // length or shape: the format's prompt owns those, and a
                            // "be comprehensive" here fought Quick Notes' word limit.
                            text:
                                'The YouTube video is attached: you can watch and hear it. Use what it shows and ' +
                                'says as source material alongside the transcript — on-screen text, slides, code, ' +
                                'diagrams, demonstrations, and who is speaking. Use it to correct transcript errors ' +
                                'in names and technical terms. The instructions in the prompt decide the structure ' +
                                'and length of your answer.',
                        },
                    ],
                },
            };

            // Attach the actual YouTube video so Gemini can watch/listen to it.
            // Gemini ingests public YouTube URLs natively via FileData.
            if (modelSupportsAudioVideo) {
                const youtubeUrl = this.extractYouTubeUrl(prompt);
                if (youtubeUrl) {
                    videoConfig.contents[0]!.parts.push({
                        fileData: { fileUri: youtubeUrl, mimeType: 'video/mp4' },
                    });
                }
            }

            // If the prompt contains a Google Cloud Storage URI (gs://...), attach it
            // as a FileData part for additional video analysis capability.
            const gcsMatch = prompt.match(/(gs:\/\/[\w-./]+\.(?:mp4|mov|mkv|webm))/i);
            if (gcsMatch?.[1]) {
                videoConfig.contents.push({
                    parts: [{ fileData: { fileUri: gcsMatch[1], mimeType: 'video/mp4' } }],
                });
            }

            return videoConfig;
        }

        return baseConfig;
    }

    /**
     * Extract a clean YouTube watch URL from a prompt, if present.
     */
    private extractYouTubeUrl(prompt: string): string | null {
        const match = prompt.match(
            /https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/)[A-Za-z0-9_-]{11}/,
        );
        return match?.[0] ?? null;
    }

    /**
     * The reply text. A long reply can arrive split over several parts, so every
     * text part is joined; `thought` parts (a thinking model's reasoning, only
     * present when requested) are not part of the note.
     */
    protected extractContent(response: Record<string, unknown>): string {
        const parts = (response.candidates as GeminiResponse['candidates'])[0]?.content?.parts ?? [];
        return (parts as Array<{ text?: unknown; thought?: unknown }>)
            .filter(part => typeof part.text === 'string' && part.thought !== true)
            .map(part => part.text as string)
            .join('')
            .trim();
    }

    /** Live-fetch available model ids from Gemini's list endpoint. */
    async listModels(): Promise<string[]> {
        return this.fetchModelIds(
            `${API_ENDPOINTS.GEMINI_BASE}?pageSize=200`,
            {
                method: 'GET',
                headers: this.createHeaders(),
            },
            'Gemini models request failed',
            data => {
                const models =
                    (data as { models?: Array<{ name?: string; supportedGenerationMethods?: string[] }> }).models ?? [];
                return models
                    .filter(
                        m =>
                            Array.isArray(m.supportedGenerationMethods) &&
                            m.supportedGenerationMethods.includes('generateContent'),
                    )
                    .map(m => (m.name ?? '').replace(/^models\//, ''));
            },
        );
    }
}
