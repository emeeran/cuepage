import { API_ENDPOINTS, AI_MODELS, PROVIDER_MODEL_OPTIONS } from '../constants/index';
import { BaseAIProvider } from './base';
import type { HttpRequest, HttpResponse } from '../services/http';
import { logger } from '../services/logger';
import { MESSAGES } from '../constants/index';
import type { AIRequestOptions, VideoTranscription } from '../types';
import type { GeminiRequestBody, GeminiResponse } from '../types/api-responses';
import type { ProviderModelEntry } from '../constants/index';
import {
    describeHttpFailure,
    extractRemoteMessage,
    isInputTokenOverflow,
    TRANSCRIPTION_TIMEOUT_MS,
    type HttpErrorCopy,
} from './error-utils';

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

/**
 * Output ceiling for a transcription. Gemini Flash models allow 65,536 output
 * tokens — roughly five hours of speech. A run that hits it is reported as truncated.
 */
const TRANSCRIPTION_MAX_OUTPUT_TOKENS = 65536;

/** What the model is told to answer when nobody speaks in the video. */
export const NO_SPEECH_MARKER = '[NO SPEECH]';

/**
 * The transcription instruction: verbatim and timestamped, never a summary. The
 * result is source material the note is built from afterwards, so anything the
 * model added here would end up presented as something the video said.
 */
const TRANSCRIPTION_PROMPT = [
    'Transcribe the speech in this video verbatim, in the language it is spoken in.',
    '',
    'Rules:',
    '- One line per sentence or short utterance. Start each line with the time it is spoken as [MM:SS], or [H:MM:SS] past one hour. Example: [01:23] And that is why it works.',
    '- Timestamps must be the real times in the video, in increasing order.',
    '- Write only what is said. Do not summarize, translate, correct, or explain, and add no headings or commentary.',
    '- Write [inaudible] for words you cannot make out. Do not guess them.',
    '- Ignore music and sound effects unless they are sung lyrics.',
    `- If nobody speaks in the video, answer exactly ${NO_SPEECH_MARKER} and nothing else.`,
].join('\n');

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
            const initial = await this.sendInitialRequest(endpoint, prompt, options);
            const response = await this.retryWithoutOversizedMedia(endpoint, prompt, initial, options);

            await this.handleAPIError(response);

            const data = (await response.json()) as GeminiResponse;
            this.assertUsableResponse(data);
            this.reportFinishReason(data.candidates?.[0]?.finishReason, options);

            return this.extractContent(data as unknown as Record<string, unknown>);
        } catch (error) {
            if (error instanceof Error) {
                throw error;
            }
            throw new Error(`Gemini processing failed: ${String(error)}`, { cause: error });
        }
    }

    /**
     * First attempt, with the video attached when the prompt called for it.
     * Ingestion of a very long video can outlast even the raised window; when the
     * attachment is what made the request heavy, degrade to the transcript text
     * immediately (the same recovery as the input-token-overflow retry) instead of
     * failing the provider. Caller cancellation stays untouched.
     */
    private async sendInitialRequest(
        endpoint: string,
        prompt: string,
        options?: AIRequestOptions,
    ): Promise<{ response: HttpResponse; body: GeminiRequestBody }> {
        const body = this.createRequestBody(prompt, options);
        const mediaAttached = hasMediaFileData(body);
        try {
            const response = await this.fetchGeneration(
                endpoint,
                this.generationRequest(body),
                options,
                mediaAttached ? MEDIA_INGEST_TIMEOUT_MS : undefined,
            );
            return { response, body };
        } catch (error) {
            const timedOut = error instanceof Error && REQUEST_TIMEOUT_MESSAGE.test(error.message);
            if (!mediaAttached || options?.signal?.aborted === true || !timedOut) throw error;
            logger.warn(
                `Gemini video ingestion timed out for ${this.model} — retrying with the transcript text only.`,
                'Gemini',
            );
            const textOnly = this.baseRequestBody(prompt, options);
            const response = await this.fetchGeneration(endpoint, this.generationRequest(textOnly), options);
            return { response, body: textOnly };
        }
    }

    /**
     * A 400 caused by the attached video exceeding the model's input-token budget
     * is retried once without the media: the transcript text alone sits far below
     * the cap, so the note can still be produced. Any other 400 throws its message.
     */
    private async retryWithoutOversizedMedia(
        endpoint: string,
        prompt: string,
        initial: { response: HttpResponse; body: GeminiRequestBody },
        options?: AIRequestOptions,
    ): Promise<HttpResponse> {
        let { response, body } = initial;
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
            logger.warn(
                `Gemini rejected the video attachment (input token limit) for ${this.model} — ` +
                    'retrying with the transcript text only.',
                'Gemini',
            );
            body = this.baseRequestBody(prompt, options);
            response = await this.fetchGeneration(endpoint, this.generationRequest(body), options);
        }
        return response;
    }

    /** Throw when the parsed response has no candidates, was safety-blocked, or lacks text. */
    private assertUsableResponse(data: GeminiResponse): void {
        const first = data.candidates?.[0];
        if (!data.candidates?.length || !first) {
            throw new Error('No response candidates returned from Gemini API');
        }

        if (first.finishReason === 'SAFETY') {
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
    private generationRequest(body: GeminiRequestBody): HttpRequest {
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

    protected createRequestBody(prompt: string, options?: AIRequestOptions): GeminiRequestBody {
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
        if (isVideoAnalysis && options?.attachVideo !== false) {
            const modelSupportsAudioVideo = GeminiProvider.supportsVideoInput(this.model);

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
            if (modelSupportsAudioVideo) this.attachYouTubeVideo(videoConfig, prompt);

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

    /** Append the prompt's YouTube URL to the first content as a `fileData` part, when there is one. */
    private attachYouTubeVideo(config: GeminiRequestBody, prompt: string): void {
        const youtubeUrl = this.extractYouTubeUrl(prompt);
        if (!youtubeUrl) return;
        config.contents[0]?.parts.push({ fileData: { fileUri: youtubeUrl, mimeType: 'video/mp4' } });
    }

    /**
     * True when `model` can take a YouTube URL as a video part: curated with
     * `supportsAudioVideo`, or a `gemini-N(.N)-flash|pro` id.
     */
    static supportsVideoInput(model: string | undefined): boolean {
        const name = String(model ?? '').toLowerCase();
        const curated = (PROVIDER_MODEL_OPTIONS['Google Gemini'] ?? ([] as ProviderModelEntry[])).some(
            entry => entry.name.toLowerCase() === name && Boolean(entry.supportsAudioVideo),
        );
        return curated || /^gemini-\d+(\.\d+)?-(flash|pro)/.test(name);
    }

    /**
     * Transcribe a public YouTube video from its audio. Google fetches the video
     * from the URL itself, so YouTube's per-IP caption throttling does not apply.
     * Frames go at low resolution because only the speech is wanted. Uses the
     * configured model when it can take video, the default Gemini model otherwise.
     */
    async transcribeVideo(videoUrl: string, options?: AIRequestOptions): Promise<VideoTranscription> {
        this.requireApiKey(MESSAGES.ERRORS.GEMINI_INVALID_KEY);
        const model = GeminiProvider.supportsVideoInput(this.model) ? this.model : AI_MODELS.GEMINI;

        const body: GeminiRequestBody = {
            contents: [
                {
                    parts: [{ fileData: { fileUri: videoUrl, mimeType: 'video/mp4' } }, { text: TRANSCRIPTION_PROMPT }],
                },
            ],
            generationConfig: {
                temperature: 0,
                maxOutputTokens: TRANSCRIPTION_MAX_OUTPUT_TOKENS,
                candidateCount: 1,
                mediaResolution: 'MEDIA_RESOLUTION_LOW',
            },
        };

        const response = await this.fetchGeneration(
            `${API_ENDPOINTS.GEMINI_BASE}/${model}:generateContent`,
            this.generationRequest(body),
            options,
            TRANSCRIPTION_TIMEOUT_MS,
        );
        await this.handleAPIError(response);

        const data = (await response.json()) as Partial<GeminiResponse>;
        const finishReason = data.candidates?.[0]?.finishReason;
        if (!data.candidates?.length) {
            throw new Error(`${this.name}: no transcription came back for this video.`);
        }
        if (finishReason === 'SAFETY' || finishReason === 'RECITATION') {
            throw new Error(`${this.name}: the transcription was blocked (${finishReason.toLowerCase()}).`);
        }
        const text = this.extractContent(data);
        return { text, truncated: finishReason === 'MAX_TOKENS', model };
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
