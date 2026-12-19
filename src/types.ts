/**
 * Core interfaces and types for the YouTube Clipper plugin
 */

/** Main plugin settings */
export interface YouTubePluginSettings {
    geminiApiKey: string;
    groqApiKey: string;
    ollamaApiKey: string;
    ollamaEndpoint: string;
    huggingFaceApiKey: string;
    openRouterApiKey: string;
    outputPath: string;
    useEnvironmentVariables: boolean;
    environmentPrefix: string;
    modelOptionsCache?: Record<string, string[]>;
    performanceMode: PerformanceMode;
    enableAutoFallback: boolean;
    /** Opt-in: shell out to a locally installed yt-dlp when native caption paths fail. */
    enableYtDlpFallback: boolean;
    /** Binary name or absolute path for the yt-dlp fallback. */
    ytDlpPath: string;
    /** Browser whose cookies yt-dlp reuses (`--cookies-from-browser`). Blank = off. Dodges per-IP 429 throttling. */
    ytDlpCookiesFromBrowser?: string;
    /** Preferred transcript language code (e.g. "en", "es"). Blank = auto (English fallback). */
    transcriptLanguage?: string;
    /** Per-format user prompt overrides. Key = OutputFormat. Empty/absent = built-in template. */
    customPrompts?: Partial<Record<OutputFormat, string>>;
    /** Emit [MM:SS](url&t=seconds) timestamp links in generated notes. */
    includeTimestamps?: boolean;
    /** Warn when a video was already processed instead of silently creating a duplicate note. */
    warnOnDuplicates?: boolean;
    /** Persist transcripts to disk so Obsidian reloads don't re-fetch YouTube. */
    persistTranscriptCache?: boolean;
    /**
     * Refuse to write a note without a transcript (default on). Off restores the old
     * behaviour: a note generated from the title and description alone, with a warning.
     */
    requireTranscript?: boolean;
    /** When captions can't be had, transcribe the video's audio with Gemini (default on; needs a Gemini key). */
    transcribeWithoutCaptions?: boolean;
    defaultMaxTokens: number;
    defaultTemperature: number;
}

/** Colour themes of the main modal. */
export type ModalTheme = 'light' | 'grey' | 'dark' | 'dark-teal';

/** What the user picked in the modal's Theme menu: a theme, or follow Obsidian. */
export type ModalThemeChoice = ModalTheme | 'auto';

/** Performance mode options */
export type PerformanceMode = 'fast' | 'balanced' | 'quality';

/** Output formats for video analysis */
export type OutputFormat =
    | 'executive-summary'
    | 'technical-analysis'
    | '3c-accelerated-learning'
    | 'atom-notes'
    | 'article'
    | 'complete-transcription'
    | 'quick-notes';

/** Video metadata from YouTube */
export interface VideoData {
    title: string;
    description: string;
    duration?: number;
    thumbnail?: string;
    channelName?: string;
    publishedAt?: string;
}

/** Response from AI provider */
export interface AIResponse {
    content: string;
    provider: string;
    model: string;
}

/** Result of video processing */
export interface ProcessingResult {
    success: boolean;
    filePath?: string;
    error?: string;
    /** Provider that actually produced the note (fallback chain may differ from selection). */
    providerUsed?: string;
    /** Model that actually produced the note. */
    modelUsed?: string;
    /** Providers that failed before the successful one, in try order. */
    failedProviders?: string[];
    /** True when the transcript exceeded the prompt budget and was truncated. */
    transcriptTruncated?: boolean;
    /** Non-fatal warnings to surface in the completion UI. */
    warnings?: string[];
    /** Set when a duplicate note already existed for this video. */
    duplicateOfPath?: string;
    /** Where the note's transcript came from; absent for a metadata-only note. */
    transcriptSource?: TranscriptSource;
}

/** Options for a single processYouTubeVideo run. */
export interface ProcessingOptions {
    format?: OutputFormat;
    /** Provider to try first; the fallback chain follows with the rest. */
    providerName?: string;
    model?: string;
    userInstructions?: string;
    /** Called as the pipeline moves between stages, for honest progress display. */
    onProgress?: (update: ProgressUpdate) => void;
    /** Aborted when the modal closes or the plugin unloads mid-run. */
    signal?: AbortSignal;
}

/** Result of one URL inside a batch run. */
export interface BatchItemResult {
    url: string;
    result: ProcessingResult;
}

/** Pipeline stages, in execution order. */
export type ProcessStage = 'metadata' | 'transcript' | 'prompt' | 'ai' | 'save';

/** Stage progress reported by the pipeline. */
export interface ProgressUpdate {
    stage: ProcessStage;
    /** Human-readable detail, e.g. the provider currently being tried. */
    detail?: string;
    /** 0-100, only when the stage length is actually knowable. */
    percent?: number;
}

/** Per-request options threaded through the AI layer. */
export interface AIRequestOptions {
    /** Aborts in-flight fetches (modal close, plugin unload). */
    signal?: AbortSignal;
    /** Per-request token ceiling — applied for this call only, never stored on the provider. */
    maxTokens?: number;
    /** Per-request sampling temperature — applied for this call only, never stored on the provider. */
    temperature?: number;
    /**
     * Called when the reply stopped because it hit `maxTokens` (Gemini
     * `MAX_TOKENS`, OpenAI-style `finish_reason: "length"`, Ollama
     * `done_reason: "length"`) — the text is returned, but its end is missing.
     */
    onOutputTruncated?: () => void;
    /**
     * `false`: send the prompt as text only, never with the video attached. Set when
     * the transcript was itself made from the video, so attaching it again would
     * only spend input tokens (and the per-minute quota) on the same audio.
     */
    attachVideo?: boolean;
}

/** A timed transcript segment. Times are seconds since video start. */
export interface TranscriptSegment {
    start: number;
    duration: number;
    text: string;
}

/** A successfully fetched transcript. */
export interface TranscriptResult {
    fullText: string;
    segments: TranscriptSegment[];
    /** Language code of the track actually used, when known. */
    language?: string;
    /** True when the track was auto-generated (ASR) rather than manually authored. */
    isAutoGenerated?: boolean;
    /** True when the source transcript hit the 150k-char ceiling (MAX_TRANSCRIPT_CHARS). */
    truncated?: boolean;
    /** Set when the transcript was made from the video itself rather than fetched from YouTube. */
    source?: TranscriptSource;
    /** `provider / model` that made a transcription (only with source 'gemini'). */
    transcribedBy?: string;
}

/**
 * Where a note's transcript came from: captions the uploader wrote, YouTube's
 * auto-generated captions, or a transcription Gemini made from the video's audio.
 */
export type TranscriptSource = 'captions' | 'auto-captions' | 'gemini';

/** Raw output of a provider's video transcription call. */
export interface VideoTranscription {
    /** `[MM:SS] text` lines, one per utterance, as the model wrote them. */
    text: string;
    /** True when the provider stopped at its output limit before the video ended. */
    truncated: boolean;
    model: string;
}

/** Why a transcript could not be fetched. */
export type TranscriptFailureReason =
    | 'restricted' // age- or region-restricted
    | 'private'
    | 'unavailable' // removed / never existed
    | 'no-captions'
    | 'network'
    | 'unknown';

/** Outcome of a transcript fetch: success or a typed failure. */
export type TranscriptOutcome =
    | { ok: true; transcript: TranscriptResult }
    | { ok: false; reason: TranscriptFailureReason; message?: string };

/** AI provider interface */
export interface AIProvider {
    readonly name: string;
    model: string;
    process(prompt: string, options?: AIRequestOptions): Promise<string>;
    processWithImage?(prompt: string, images?: (string | ArrayBuffer)[], options?: AIRequestOptions): Promise<string>;
    /** Live-fetch the models available under this provider's credentials. */
    listModels?(): Promise<string[]>;
    /** Transcribe a public YouTube video from its audio (only providers that can watch video). */
    transcribeVideo?(videoUrl: string, options?: AIRequestOptions): Promise<VideoTranscription>;
    setModel?(model: string): void;
    setTimeout?(timeout: number): void;
    setMaxTokens?(maxTokens: number): void;
    setTemperature?(temperature: number): void;
    maxTokens?: number;
    temperature?: number;
    cleanup?(): void;
}
