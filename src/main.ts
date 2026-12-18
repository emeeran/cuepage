/* eslint-disable max-lines */
import { handleError } from './services/error-handler';
import { errorMessage, logger, LogLevel, setLogLevel } from './services/logger';
import { MESSAGES } from './constants/index';
import {
    AIResponse,
    OutputFormat,
    PerformanceMode,
    ProcessStage,
    ProcessingOptions,
    ProcessingResult,
    TranscriptFailureReason,
    TranscriptSegment,
    TranscriptSource,
    VideoData,
    YouTubePluginSettings,
} from './types';
import { AIService } from './services/ai-service';
import { YouTubeVideoService } from './video-data';
import { ServiceContainer } from './services/service-container';
import { UrlHandler, UrlDetectionResult } from './services/url-handler';
import { ValidationUtils } from './validation';
import { YouTubeSettingsTab } from './settings-tab';
import { YouTubeUrlModal } from './components/features/youtube';
import { ProcessingHistoryService, PROCESSING_HISTORY_KEY, withPluginDataLock } from './services/processing-history';
import { SecureConfigService } from './secure-config';
import { MAX_TRANSCRIPT_CHARS } from './services/transcript-service';
import { resolveGenerationParams } from './templates/format-config';
import { checkNoteStructure } from './templates/format-check';
import { Notice, Plugin, TFile } from 'obsidian';
import { DEFAULT_SETTINGS } from './constants/defaults';

// Re-exported for the settings tab and the test suite's parity guard.
export { DEFAULT_SETTINGS };

const PLUGIN_PREFIX = 'ytp';

/**
 * A single processYouTubeVideo run: the shared {@link ProcessingOptions}
 * contract, plus the per-run knobs the modal used to pass positionally. The
 * extras are optional, so callers passing only the shared contract keep working.
 */
interface ProcessRunOptions extends ProcessingOptions {
    performanceMode?: PerformanceMode;
    maxTokens?: number;
    temperature?: number;
    enableAutoFallback?: boolean;
}

/**
 * Thrown (internally) when a run is aborted. Caught at the top of
 * processYouTubeVideo and turned into a clean result, not an error notice.
 */
class ProcessingCancelled extends Error {
    constructor() {
        super('Processing cancelled');
        this.name = 'ProcessingCancelled';
    }
}

/** User-facing copy per typed transcript failure, as distinct as the reasons. */
const TRANSCRIPT_FAILURE_MESSAGES: Record<TranscriptFailureReason, string> = {
    restricted: '🔒 Age/region restricted — YouTube will not serve captions for this video.',
    private: '🔒 This video is private, so its transcript is unavailable.',
    unavailable: '🔍 This video is unavailable — it may have been removed, or the link is wrong.',
    'no-captions': '🚫 No captions available for this video',
    network: '🌐 Network error while fetching the transcript. Check your connection and try again.',
    unknown:
        '⚠️ Transcript could not be fetched — YouTube blocked anonymous caption downloads for this video. ' +
        'Enable "yt-dlp transcript fallback" in settings (desktop only) and retry.',
};

const NO_CAPTIONS_MESSAGE = TRANSCRIPT_FAILURE_MESSAGES['no-captions'];

/** Legacy transcript path failing outright (no typed reason to show). */
const TRANSCRIPT_FETCH_FAILED_MESSAGE = '⚠️ Could not fetch the transcript.';

/**
 * Caption failures that transcribing the audio can get around: there are no
 * captions, or YouTube refused or throttled the download. Transcription fetches
 * the video from Google's side, so a per-IP 429 here does not apply there.
 * Private, removed and restricted videos stay out of reach either way.
 */
const TRANSCRIBABLE_FAILURES: ReadonlySet<TranscriptFailureReason> = new Set<TranscriptFailureReason>([
    'no-captions',
    'unknown',
    'network',
]);

const TRANSCRIPTION_DISABLED_HINT =
    '🎙️ Turn on "Transcribe videos without captions" in settings to have Gemini transcribe it from the audio.';

const TRANSCRIPTION_UNAVAILABLE_HINT =
    '🎙️ Add a Gemini API key in settings to have videos without captions transcribed from their audio.';

const NO_NOTE_WITHOUT_TRANSCRIPT =
    'No note was written: without a transcript it could only be guessed from the title and description.';

const TRANSCRIPTION_TRUNCATED_WARNING =
    'The transcription stopped before the end of the video, so the note covers the first part only.';

const METADATA_ONLY_WARNING =
    'No transcript — the note was generated from the title and description only, so it is mostly guesswork.';

/** What the caption fetch found. `missing` may still be rescued by transcription; `failed` cannot. */
type CaptionFetch =
    | {
          kind: 'transcript';
          fullText: string;
          segments?: TranscriptSegment[];
          truncated?: boolean;
          source?: TranscriptSource;
      }
    | { kind: 'missing'; reason: TranscriptFailureReason; message: string }
    | { kind: 'failed'; error: string };

/** One run's context for the transcript step. */
interface TranscriptRun {
    videoId: string;
    videoData: VideoData;
    signal: AbortSignal;
    progress: (stage: ProcessStage, detail?: string) => void;
    warnings: string[];
}

/** The transcript a note is built from; no `fullText` only for an allowed metadata-only note. */
type ResolvedTranscript =
    | {
          ok: true;
          kind: 'transcript';
          fullText?: string;
          segments?: TranscriptSegment[];
          truncated?: boolean;
          source?: TranscriptSource;
      }
    | { ok: false; error: string };

/**
 * Warning for the transcript *source* ceiling (transcript-service stops reading
 * segments past this many characters). Distinct from the per-format prompt
 * budget, which PromptService reports through `onTruncated` with real numbers.
 */
const transcriptSourceCapWarning = (limit: number): string =>
    `Transcript capped at the source ceiling of ${limit.toLocaleString()} characters — ` +
    'the analysis covers the first portion only.';

/** Warning for PromptService trimming the transcript to a format's budget. */
/** The reply stopped at the output-token limit, so the note's end is missing. */
const outputTruncatedWarning = (maxTokens: number): string =>
    `⚠️ The AI stopped at its ${maxTokens.toLocaleString()}-token output limit, so the end of the note is missing. ` +
    'Raise "Max tokens" in settings, or pick a shorter format.';

/** Sections the format's skeleton asks for that the reply does not have. */
const missingSectionsWarning = (sections: string[]): string =>
    `The note is missing ${sections.length > 1 ? 'sections' : 'a section'} this format usually has: ${sections.join(', ')}.`;

const transcriptTrimmedWarning = (info: { budget: number; originalLength: number }): string =>
    `Transcript trimmed to the first ${info.budget.toLocaleString()} of ` +
    `${info.originalLength.toLocaleString()} characters for this format.`;

/**
 * Per-provider failure reasons are shortened before they are joined into the
 * aggregate "All AI providers failed" message. Generous enough to keep e.g.
 * Ollama's full `ollama pull <model>` command intact, small enough that six
 * reasons stay readable in a Notice.
 */
const MAX_PROVIDER_REASON_CHARS = 240;
/** Hard ceiling for the joined aggregate message. */
const MAX_AGGREGATE_ERROR_CHARS = 1500;

/** Credential fields in plugin data, with the short label used in the redacted log. */
const SECRET_SETTING_KEYS: ReadonlyArray<[keyof YouTubePluginSettings, string]> = [
    ['geminiApiKey', 'gemini'],
    ['groqApiKey', 'groq'],
    ['ollamaApiKey', 'ollama'],
    ['huggingFaceApiKey', 'huggingFace'],
    ['openRouterApiKey', 'openRouter'],
];

/**
 * Summarize plugin data without logging a single value: which credentials are
 * set, plus the *names* (never the contents) of everything else stored.
 */
function redactPluginData(data: unknown): Record<string, unknown> {
    if (!data || typeof data !== 'object') return {};

    const record = data as Record<string, unknown>;
    const keys: Record<string, boolean> = {};
    for (const [key, label] of SECRET_SETTING_KEYS) {
        const value = record[key];
        keys[label] = typeof value === 'string' && value.length > 0;
    }

    const known = new Set<string>(SECRET_SETTING_KEYS.map(([key]) => key as string));
    const otherKeys = Object.keys(record)
        .filter(name => !known.has(name))
        .sort();

    return {
        keys,
        useEnvironmentVariables: record['useEnvironmentVariables'] === true,
        otherKeys,
    };
}

export default class YoutubeClipperPlugin extends Plugin {
    private _settings: YouTubePluginSettings = DEFAULT_SETTINGS;
    private serviceContainer?: ServiceContainer;
    private ribbonIcon?: HTMLElement | null;
    private isUnloading = false;
    private operationCount = 0;
    private urlHandler?: UrlHandler;
    private modalOpen = false;
    private historyService?: ProcessingHistoryService;
    /** Controllers of runs that had no signal of their own, aborted on unload. */
    private readonly activeRunControllers = new Set<AbortController>();

    async onload(): Promise<void> {
        // Version comes from manifest.json — never hardcode it here.
        logger.info(`Initializing YoutubeClipper Plugin v${this.manifest.version}...`);

        try {
            await this.loadSettings();
            this.setupLogger();
            await this.initializeServices();
            this.registerUIComponents();
            this.setupUrlHandling();
            this.setupProtocolHandler();

            logger.info('Plugin loaded successfully', 'Plugin');
        } catch (error) {
            logger.error('Failed to load plugin', 'Plugin', {
                error: error instanceof Error ? error.message : String(error),
            });
            handleError(error as Error, 'Plugin initialization');
            this.cleanupUIElements();
            new Notice('Failed to load YoutubeClipper Plugin. Check console for details.');
        }
    }

    onunload(): void {
        logger.info('Unloading YoutubeClipper Plugin...', 'Plugin');
        this.isUnloading = true;

        try {
            // Cancel in-flight runs so their fetches and writes stop immediately.
            for (const controller of this.activeRunControllers) {
                controller.abort();
            }
            this.activeRunControllers.clear();
            YouTubeUrlModal.closeActiveInstance();
            this.urlHandler?.clear();
            this.serviceContainer?.clearServices();
            this.cleanupUIElements();

            logger.info('Plugin unloaded successfully', 'Plugin');
        } catch (error) {
            logger.error('Error during plugin unload', 'Plugin', {
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    private setupLogger(): void {
        // Dev builds get debug-level logging; production keeps the INFO default.
        const isDev = process.env.NODE_ENV === 'development';
        setLogLevel(isDev ? LogLevel.DEBUG : LogLevel.INFO);
    }

    private async initializeServices(): Promise<void> {
        // `manifest.dir` scopes the opt-in on-disk transcript cache to this plugin.
        this.serviceContainer = new ServiceContainer(this._settings, this.app, this.manifest.dir);
        this.urlHandler = new UrlHandler(this.app, this._settings, this.handleUrlDetection.bind(this));
        this.historyService = new ProcessingHistoryService(this);
        await this.historyService.loadAsync();
    }

    private setupUrlHandling(): void {
        if (!this.urlHandler) return;

        const urlHandler = this.urlHandler;

        this.registerEvent(
            this.app.vault.on('create', file => {
                if (file instanceof TFile) {
                    void this.safeOperation(() => urlHandler.handleFileCreate(file), 'Handle file create');
                }
            }),
        );

        this.registerEvent(
            this.app.workspace.on('active-leaf-change', () => {
                void this.safeOperation(() => urlHandler.handleActiveLeafChange(), 'Handle active leaf change');
            }),
        );
    }

    private setupProtocolHandler(): void {
        try {
            this.registerObsidianProtocolHandler('youtube-clipper', params => {
                // `params` is attacker-controlled (any web page can open the
                // obsidian:// URL) — never log it verbatim, the video id is enough.
                const raw = params.url ?? params.content ?? params.path ?? '';
                logger.info('[YT-Clipper] Protocol received', 'Plugin', {
                    videoId: ValidationUtils.extractVideoId(raw) ?? '',
                });
                this.urlHandler?.handleProtocol(params);
            });
            logger.info('[YT-Clipper] Protocol handler registered successfully', 'Plugin');
        } catch (error) {
            logger.error('[YT-Clipper] Protocol handler registration failed:', 'Plugin', { error });
            logger.debug('Protocol handler not available', 'Plugin');
        }
    }

    private registerUIComponents(): void {
        this.ribbonIcon = this.addRibbonIcon('youtube', 'Process YouTube Video', () => {
            logger.info('[YT-CLIPPER] Ribbon icon clicked', 'Plugin');
            void this.safeShowUrlModal();
        });

        logger.info('Ribbon icon set successfully', 'Plugin');

        this.addCommand({
            id: `${PLUGIN_PREFIX}-process-youtube-video`,
            name: 'Process YouTube Video',
            callback: () => {
                logger.info('[YT-CLIPPER] Process command triggered', 'Plugin');
                void this.safeShowUrlModal();
            },
        });

        this.addSettingTab(
            new YouTubeSettingsTab(this.app, {
                plugin: this,
                onSettingsChange: this.handleSettingsChange.bind(this),
            }),
        );

        this.addCommand({
            id: `${PLUGIN_PREFIX}-open-url-from-clipboard`,
            name: 'YouTube Clipper: Open URL Modal (from clipboard)',
            callback: async () => {
                await this.handleClipboardUrl();
            },
        });

        this.addCommand({
            id: `${PLUGIN_PREFIX}-clear-transcript-cache`,
            name: 'Clear transcript cache',
            callback: async () => {
                if (!this.serviceContainer) {
                    return;
                }
                await this.serviceContainer.clearTranscriptCache();
                new Notice('🧹 Transcript cache cleared.');
                logger.info('Transcript cache cleared via command', 'Plugin');
            },
        });
    }

    private cleanupUIElements(): void {
        if (this.ribbonIcon) {
            this.ribbonIcon.remove();
            this.ribbonIcon = null;
        }
    }

    private handleUrlDetection(result: UrlDetectionResult): void {
        logger.info('URL detected, opening modal', 'Plugin', {
            url: result.url,
            source: result.source,
            filePath: result.filePath,
        });
        void this.safeShowUrlModal(result.url);
    }

    private async handleClipboardUrl(): Promise<void> {
        try {
            if (!this.urlHandler) return;

            // A clipboard URL is dispatched to the modal by the handler itself.
            if (await this.urlHandler.handleClipboardUrl()) return;

            // No URL in clipboard: `window.prompt` throws in Electron, so open
            // the modal empty and let the user paste there instead.
            new Notice('No YouTube URL in clipboard — paste one into the modal.');
            void this.safeShowUrlModal();
        } catch (error) {
            handleError(error as Error, 'Open URL from clipboard');
        }
    }

    private async safeShowUrlModal(initialUrl?: string): Promise<void> {
        logger.debug('[YT-CLIPPER] safeShowUrlModal called', 'Plugin', {
            initialUrl,
            hasServiceContainer: !!this.serviceContainer,
        });

        if (!this.serviceContainer) {
            logger.error('[YT-CLIPPER] Cannot show modal - missing services', 'Plugin');
            return;
        }

        // Direct modal opening for reliability
        try {
            await this.openYouTubeUrlModal(initialUrl);
        } catch (error) {
            logger.error('[YT-CLIPPER] Failed to open modal:', 'Plugin', { error });
        }
    }

    // eslint-disable-next-line max-lines-per-function
    private async openYouTubeUrlModal(initialUrl?: string): Promise<void> {
        logger.debug('[YT-CLIPPER] openYouTubeUrlModal called', 'Plugin', { initialUrl });
        if (this.isUnloading) {
            logger.info('Plugin is unloading, ignoring modal request');
            return;
        }

        try {
            if (!this.serviceContainer) return;

            const aiService = this.serviceContainer.aiService;
            const providers = aiService ? aiService.getProviderNames() : [];
            // Use cached models if available, modal will auto-fetch from API on open
            const modelOptionsMap: Record<string, string[]> = this._settings.modelOptionsCache ?? {};

            const modal = new YouTubeUrlModal(this.app, {
                onProcess: (url: string, runOptions?: ProcessingOptions) => this.processYouTubeVideo(url, runOptions),
                onOpenFile: this.openFileByPath.bind(this),
                ...(initialUrl && { initialUrl }),
                providers,
                defaultMaxTokens: this._settings.defaultMaxTokens,
                defaultTemperature: this._settings.defaultTemperature,
                modelOptions: modelOptionsMap,
                fetchModels: async () => {
                    try {
                        if (!this.serviceContainer) {
                            return modelOptionsMap;
                        }
                        const aiService = this.serviceContainer.aiService;
                        const map = await aiService.fetchLatestModels();
                        this._settings.modelOptionsCache = map;

                        await this.saveSettings();
                        return map;
                    } catch (error) {
                        logger.warn(
                            `Model list refresh failed, keeping cached list: ${error instanceof Error ? error.message : String(error)}`,
                            'Plugin',
                        );
                        return modelOptionsMap;
                    }
                },
                fetchModelsForProvider: async (provider: string, forceRefresh = false) => {
                    try {
                        if (!this.serviceContainer) {
                            return [];
                        }
                        const aiService = this.serviceContainer.aiService;
                        const models = await aiService.fetchLatestModelsForProvider(provider, forceRefresh);
                        if (models && models.length > 0) {
                            // Update model cache
                            this._settings.modelOptionsCache = {
                                ...this._settings.modelOptionsCache,
                                [provider]: models,
                            };

                            await this.saveSettings();
                        }
                        return models;
                    } catch (error) {
                        logger.warn(
                            `Model list refresh failed for ${provider}: ${error instanceof Error ? error.message : String(error)}`,
                            'Plugin',
                        );
                        return [];
                    }
                },
                enableAutoFallback: this._settings.enableAutoFallback ?? true,
                onModalClosed: () => {
                    this.modalOpen = false;
                },
            });

            if (this.modalOpen) {
                new Notice('📝 YouTube to Note is already open — finish or close that one first.');
                return;
            }
            this.modalOpen = true;
            modal.open();
        } catch (error) {
            // open() threw before the modal existed — release the slot so the
            // next attempt isn't blocked until reload.
            this.modalOpen = false;
            handleError(error as Error, 'Opening YouTube URL modal');
        }
    }

    /**
     * Warn when the reply came back incomplete: cut off at the output-token
     * limit (reported by the provider), or missing sections its format's
     * skeleton asks for. The note is still saved — a partial note beats none.
     * A custom prompt defines its own structure, so only the cut-off is checked.
     */
    private checkReplyShape(
        content: string,
        format: OutputFormat,
        outputTruncated: boolean,
        maxTokens: number,
        warnings: string[],
    ): void {
        if (outputTruncated) {
            warnings.push(outputTruncatedWarning(maxTokens));
            logger.warn('AI reply hit the output-token limit', 'Plugin', { format, maxTokens });
            return;
        }
        if (this._settings.customPrompts?.[format]?.trim()) return;
        const { missingSections } = checkNoteStructure(content, format);
        if (missingSections.length) {
            warnings.push(missingSectionsWarning(missingSections));
            logger.info('AI reply is missing expected sections', 'Plugin', { format, missingSections });
        }
    }

    /**
     * Turn a YouTube URL into a note in the vault.
     *
     * Never throws: every outcome — success, failure and cancellation — comes
     * back as a {@link ProcessingResult} so the caller can render it.
     *
     * `url` is the YouTube video URL; `options` carries per-run overrides,
     * the progress callback and the abort signal.
     */
    // eslint-disable-next-line max-lines-per-function, complexity
    async processYouTubeVideo(url: string, options: ProcessRunOptions = {}): Promise<ProcessingResult> {
        const {
            format = 'executive-summary',
            model,
            providerName,
            performanceMode,
            maxTokens,
            temperature,
            enableAutoFallback,
            userInstructions,
            onProgress,
            signal: externalSignal,
        } = options;

        if (this.isUnloading) {
            logger.warn('Plugin is unloading — ignoring video processing request', 'Plugin');
            return { success: false, error: 'Plugin is shutting down' };
        }

        // Canonicalize once at the entry: intake patterns are unanchored, so
        // everything downstream (frontmatter source, prompt, timestamp links)
        // must only ever see the canonical watch URL.
        url = ValidationUtils.canonicalWatchUrl(url) ?? url;

        // One controller per run. An external signal (modal close) aborts it;
        // with no external signal, onunload owns the abort instead.
        const controller = new AbortController();
        const signal = controller.signal;
        const onExternalAbort = () => controller.abort();
        if (externalSignal) {
            if (externalSignal.aborted) controller.abort();
            else externalSignal.addEventListener('abort', onExternalAbort);
        }
        // Registered unconditionally: an external signal (modal close) usually
        // owns the abort, but onunload must be able to abort ANY in-flight run
        // even if its owner never fires.
        this.activeRunControllers.add(controller);

        const result: ProcessingResult = { success: false };
        const warnings: string[] = [];
        result.warnings = warnings;

        let userNotified = false;

        /** Throws once the run has been cancelled. */
        const assertLive = (): void => {
            if (signal.aborted) throw new ProcessingCancelled();
        };

        const progress = (stage: ProcessStage, detail?: string): void => {
            if (!onProgress) return;
            try {
                onProgress({ stage, detail });
            } catch (error) {
                logger.warn('Progress callback failed', 'Plugin', {
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        };

        try {
            assertLive();
            new Notice(MESSAGES.PROCESSING);

            const validation = ValidationUtils.validateSettings(this._settings as unknown as Record<string, unknown>);
            if (!validation.isValid) {
                throw new Error(`Configuration invalid: ${validation.errors.join(', ')}`);
            }

            if (!this.serviceContainer) throw new Error('Service container not initialized');

            const { videoService, aiService, fileService, promptService } = this.serviceContainer;

            const videoId = videoService.extractVideoId(url);
            if (!videoId) {
                throw new Error(MESSAGES.ERRORS.VIDEO_ID_EXTRACTION);
            }

            // Duplicate check, before any AI work. Warn and continue — never block.
            const existing = this.historyService?.find(videoId);
            if (existing && this._settings.warnOnDuplicates !== false) {
                result.duplicateOfPath = existing.filePath;
                const processedOn = new Date(existing.processedAt);
                const when = Number.isNaN(processedOn.getTime()) ? 'an unknown date' : processedOn.toLocaleDateString();
                warnings.push(`This video was already processed on ${when} — a duplicate note may be created`);
                new Notice(`ℹ️ Duplicate: this video was already processed on ${when}.`);
            }

            progress('metadata', 'Fetching video metadata…');
            const videoData = await videoService.getVideoData(videoId, signal);
            assertLive();

            progress('transcript', 'Fetching transcript…');
            const captions = await this.fetchTranscript(videoService, videoId, signal);
            assertLive();
            const transcript = await this.resolveTranscript(captions, {
                videoId,
                videoData,
                signal,
                progress,
                warnings,
            });
            assertLive();
            if (!transcript.ok) {
                result.error = transcript.error;
                return result;
            }
            result.transcriptSource = transcript.source;
            if (transcript.truncated) {
                // The source ceiling fired inside the transcript service.
                result.transcriptTruncated = true;
                warnings.push(transcriptSourceCapWarning(MAX_TRANSCRIPT_CHARS));
            }

            // Segments are only handed over when timestamp links are enabled.
            const segments = this._settings.includeTimestamps !== false ? transcript.segments : undefined;

            // Set as soon as PromptService trims the transcript to this format's
            // budget — the real numbers, not a guess.
            const onTruncated = (info: { budget: number; originalLength: number }): void => {
                result.transcriptTruncated = true;
                warnings.push(transcriptTrimmedWarning(info));
            };

            // A transcript Gemini made from the video already holds its audio, so the
            // video is not attached again: that would re-spend input tokens — often
            // the free tier's per-minute quota — on the same speech.
            const attachVideo = transcript.source !== 'gemini';

            progress('prompt', 'Building prompt…');
            const prompt = promptService.createAnalysisPrompt({
                videoData,
                videoUrl: url,
                format,
                transcript: transcript.fullText,
                segments,
                performanceMode: performanceMode ?? this._settings.performanceMode ?? 'balanced',
                providerName,
                videoAttached: attachVideo,
                userInstructions,
                customPrompts: this._settings.customPrompts,
                onTruncated,
            });

            // Per-request generation parameters travel with the request, so two
            // concurrent runs cannot clobber each other's provider state. The
            // format raises the output budget when its skeleton needs more room
            // and caps the temperature where it must stay faithful to the source.
            const { maxTokens: effectiveMaxTokens, temperature: effectiveTemperature } = resolveGenerationParams(
                format,
                {
                    maxTokens: maxTokens ?? this._settings.defaultMaxTokens,
                    temperature: temperature ?? this._settings.defaultTemperature,
                },
                transcript.fullText?.length ?? 0,
            );

            logger.info('Processing video', 'AIService', {
                videoId,
                format,
                provider: providerName ?? 'Auto',
                model: model ?? 'Default',
                maxTokens: effectiveMaxTokens,
                temperature: effectiveTemperature,
            });

            progress('ai', 'Contacting AI providers…');
            const chain = this.buildProviderChain(
                providerName,
                aiService,
                enableAutoFallback ?? this._settings.enableAutoFallback ?? true,
            );
            const failedProviders: string[] = [];
            const failedReasons = new Map<string, string>();
            let aiResponse: AIResponse | undefined;
            let lastError: unknown;
            // Set by the provider whose reply is kept; reset for every attempt.
            let outputTruncated = false;

            // A model override is provider-specific: the user's Gemini model name
            // must NOT be sent to Ollama/OpenRouter/etc. when the chain falls
            // back — each fallback provider uses its own default model.
            const [primaryProvider] = chain;
            const modelOverrideFor = (provider: string): string | undefined => {
                if (!model) return undefined;
                // Explicit selection: the override rides with the chosen provider.
                if (providerName) return provider === primaryProvider ? model : undefined;
                // Auto mode: only hand the model to a provider that actually
                // offers it (per its known model list) — otherwise a Gemini
                // model name would land on Groq and fail spuriously.
                const known = aiService.getProviderModels(provider);
                return Array.isArray(known) && known.includes(model) ? model : undefined;
            };

            // The fallback chain is driven here rather than inside the AI service
            // so each provider's failure can be attributed in the result.
            for (const name of chain) {
                assertLive();
                progress('ai', `Trying ${name}…`);
                outputTruncated = false;
                try {
                    aiResponse = await aiService.processWith(name, prompt, modelOverrideFor(name), undefined, false, {
                        signal,
                        maxTokens: effectiveMaxTokens,
                        temperature: effectiveTemperature,
                        attachVideo,
                        onOutputTruncated: () => {
                            outputTruncated = true;
                        },
                    });
                    break;
                } catch (error) {
                    if (signal.aborted) throw new ProcessingCancelled();
                    failedProviders.push(name);
                    const message = (error instanceof Error ? error.message : String(error)).slice(
                        0,
                        MAX_PROVIDER_REASON_CHARS,
                    );
                    failedReasons.set(name, message);
                    lastError = error;
                    logger.warn('Provider failed — trying the next one', 'Plugin', {
                        provider: name,
                        error: message,
                    });
                }
            }

            if (!aiResponse) {
                // Surface WHY each provider failed, not just the last one's
                // message — the tail of the chain is usually the least
                // informative (e.g. local Ollama missing a model).
                const summary =
                    [...failedReasons.entries()]
                        // Provider messages already lead with the provider's name; don't repeat it.
                        .map(([name, message]) => (message.startsWith(`${name}:`) ? message : `${name}: ${message}`))
                        .join(' · ') || 'no provider was attempted';
                const error = lastError instanceof Error ? lastError : new Error('All AI providers failed');
                const full = `All AI providers failed — ${summary}`;
                // Cut on a word boundary so the tail never ends mid-word.
                const truncated =
                    full.length > MAX_AGGREGATE_ERROR_CHARS
                        ? `${full.slice(0, MAX_AGGREGATE_ERROR_CHARS).replace(/\s+\S*$/, '')}…`
                        : full;
                const enriched = new Error(truncated);
                logger.error('AI Processing failed', 'Plugin', { error: error.message, summary });
                result.failedProviders = failedProviders;
                result.error = enriched.message;
                userNotified = true;
                // The aggregate already carries per-provider attribution — never run it
                // through quota classification, which substring-matches the joined
                // reasons and replaces the real causes with one provider's notice.
                handleError(enriched, 'AI Processing');
                throw enriched;
            }

            logger.info('AI Response received', 'AIService', {
                provider: aiResponse.provider,
                model: aiResponse.model,
                contentLength: aiResponse.content?.length ?? 0,
            });

            result.providerUsed = aiResponse.provider;
            result.modelUsed = aiResponse.model;
            if (failedProviders.length > 0) {
                result.failedProviders = failedProviders;
                warnings.push(`⚠️ Fell back to ${aiResponse.provider} after ${failedProviders.join(', ')} failed.`);
            }
            this.checkReplyShape(aiResponse.content, format, outputTruncated, effectiveMaxTokens, warnings);

            progress('ai', 'Formatting note…');
            const formattedContent = promptService.processAIResponse(
                aiResponse.content,
                aiResponse.provider,
                aiResponse.model,
                format,
                videoData,
                url,
                segments,
                transcript.source,
            );

            progress('save', 'Saving note…');
            assertLive();
            const filePath = await fileService.saveToFile(videoData.title, formattedContent, this._settings.outputPath);

            // The note now exists in the vault, so the run has succeeded. Commit that before
            // any bookkeeping: a late cancel or a failed history write must not turn a written
            // note into a "cancelled"/failed result that drops its path.
            result.success = true;
            result.filePath = filePath;

            if (this.historyService) {
                try {
                    await this.historyService.add({
                        videoId,
                        title: videoData.title,
                        url,
                        format,
                        provider: aiResponse.provider,
                        model: aiResponse.model,
                        filePath,
                        channelName: videoData.channelName,
                        duration: videoData.duration,
                    });
                } catch (error) {
                    logger.warn('Note saved, but recording it in processing history failed', 'Plugin', {
                        error: error instanceof Error ? error.message : String(error),
                    });
                }
            }

            new Notice(MESSAGES.SUCCESS(videoData.title));
            return result;
        } catch (error) {
            // Defensive: nothing after the save should throw, but if it does the note still exists.
            if (result.success) return result;
            if (error instanceof ProcessingCancelled || signal.aborted) {
                logger.info('Video processing cancelled', 'Plugin', { url });
                return { ...result, error: 'Processing cancelled' };
            }

            const message = error instanceof Error ? error.message : String(error);
            logger.error('Video processing failed', 'Plugin', { error: message });
            if (!userNotified) {
                new Notice(`❌ ${message}`);
            }
            return { ...result, error: message };
        } finally {
            if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
            this.activeRunControllers.delete(controller);
        }
    }

    /**
     * Fetch the video's captions, preferring the typed outcome API (which explains
     * *why* a transcript is missing) and falling back to the legacy `{ fullText }`
     * API when the service does not implement it.
     *
     * Three answers: a transcript; `missing`, which transcription can still rescue
     * (no captions, YouTube blocking or throttling the download); or `failed`, which
     * nothing can (private, removed, restricted) — already shown to the user.
     */
    // eslint-disable-next-line max-lines-per-function, complexity
    private async fetchTranscript(
        videoService: YouTubeVideoService,
        videoId: string,
        signal?: AbortSignal,
    ): Promise<CaptionFetch> {
        const language = this._settings.transcriptLanguage;

        if (typeof videoService.fetchTranscriptOutcome === 'function') {
            try {
                const outcome = await videoService.fetchTranscriptOutcome(videoId, language, signal);

                if (outcome.ok) {
                    const { fullText, segments, truncated, isAutoGenerated } = outcome.transcript;
                    if (!fullText?.trim()) {
                        return { kind: 'missing', reason: 'no-captions', message: NO_CAPTIONS_MESSAGE };
                    }
                    logger.info('Transcript fetched successfully', 'Plugin', {
                        videoId,
                        transcriptLength: fullText.length,
                        segments: segments.length,
                        truncated: truncated === true,
                    });
                    return {
                        kind: 'transcript',
                        fullText,
                        segments,
                        truncated: truncated === true,
                        source: outcome.transcript.source ?? (isAutoGenerated ? 'auto-captions' : 'captions'),
                    };
                }

                const message = TRANSCRIPT_FAILURE_MESSAGES[outcome.reason];
                // The service's own message is specific (pot-gating, a yt-dlp
                // failure mode); append it so a failed fallback is
                // distinguishable from one that never ran.
                const detail = outcome.message?.trim();
                const fullMessage = detail ? `${message}\n${detail}` : message;
                // A mid-fetch cancel often looks like a network failure to the
                // service — report cancellation, not a bogus failure notice.
                if (signal?.aborted) throw new ProcessingCancelled();
                logger.warn('Transcript unavailable', 'Plugin', {
                    videoId,
                    reason: outcome.reason,
                    detail: outcome.message,
                });
                if (TRANSCRIBABLE_FAILURES.has(outcome.reason)) {
                    return { kind: 'missing', reason: outcome.reason, message: fullMessage };
                }
                new Notice(fullMessage);
                return { kind: 'failed', error: fullMessage };
            } catch (error) {
                if (error instanceof ProcessingCancelled || signal?.aborted) throw new ProcessingCancelled();
                logger.warn('Typed transcript fetch failed — falling back to legacy path', 'Plugin', {
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }

        // Legacy path: `{ fullText } | null` — no segments, no typed failures.
        if (signal?.aborted) throw new ProcessingCancelled();
        try {
            if (!videoService.getTranscript) {
                return { kind: 'missing', reason: 'unknown', message: TRANSCRIPT_FETCH_FAILED_MESSAGE };
            }

            const transcriptData = await videoService.getTranscript(videoId, language, signal);
            if (transcriptData?.fullText) {
                logger.info('Transcript fetched successfully', 'Plugin', {
                    videoId,
                    transcriptLength: transcriptData.fullText.length,
                });
                return { kind: 'transcript', fullText: transcriptData.fullText };
            }

            logger.warn('No transcript available', 'Plugin', { videoId });
            return { kind: 'missing', reason: 'no-captions', message: NO_CAPTIONS_MESSAGE };
        } catch (error) {
            if (error instanceof ProcessingCancelled || signal?.aborted) throw new ProcessingCancelled();
            logger.warn('Could not fetch transcript', 'Plugin', {
                error: error instanceof Error ? error.message : String(error),
            });
            return { kind: 'missing', reason: 'unknown', message: TRANSCRIPT_FETCH_FAILED_MESSAGE };
        }
    }

    /**
     * Turn the caption fetch into the transcript the note is built from. Missing
     * captions are transcribed from the video's audio when that is enabled and
     * possible. With still no transcript, the run stops (`requireTranscript`,
     * the default) rather than have a model guess the video from its title and
     * description; with it off, the old metadata-only note is written.
     *
     * Notices are raised here, once, with the whole story.
     */
    private async resolveTranscript(fetched: CaptionFetch, run: TranscriptRun): Promise<ResolvedTranscript> {
        if (fetched.kind === 'transcript') return { ok: true, ...fetched };
        if (fetched.kind === 'failed') return { ok: false, error: fetched.error };

        const transcribed = await this.transcribeFromAudio(run);
        if (transcribed.transcript) return transcribed.transcript;

        if (this._settings.requireTranscript !== false) {
            const error = `${fetched.message}\n${transcribed.why}\n${NO_NOTE_WITHOUT_TRANSCRIPT}`;
            new Notice(error);
            return { ok: false, error };
        }

        new Notice(`${fetched.message}\n${transcribed.why}`);
        run.warnings.push(METADATA_ONLY_WARNING);
        return { ok: true, kind: 'transcript' };
    }

    /**
     * Transcribe the video from its audio, or explain why that did not happen
     * (turned off, no provider able to, or the attempt failed).
     */
    private async transcribeFromAudio(
        run: TranscriptRun,
    ): Promise<{ transcript: ResolvedTranscript; why?: undefined } | { transcript?: undefined; why: string }> {
        if (this._settings.transcribeWithoutCaptions === false) return { why: TRANSCRIPTION_DISABLED_HINT };
        const transcriber = this.serviceContainer?.transcriptionService;
        if (transcriber?.isAvailable() !== true) return { why: TRANSCRIPTION_UNAVAILABLE_HINT };

        run.progress('transcript', 'No captions — Gemini is transcribing the audio (this can take a few minutes)…');
        try {
            const transcript = await transcriber.transcribe(run.videoId, {
                signal: run.signal,
                durationSeconds: run.videoData.duration,
            });
            run.warnings.push(
                `🎙️ No captions — transcribed from the video's audio by ${transcript.transcribedBy ?? 'Gemini'}. ` +
                    'Names and numbers may be misheard.',
            );
            if (transcript.truncated) run.warnings.push(TRANSCRIPTION_TRUNCATED_WARNING);
            return {
                transcript: {
                    ok: true,
                    kind: 'transcript',
                    fullText: transcript.fullText,
                    segments: transcript.segments,
                    source: 'gemini',
                },
            };
        } catch (error) {
            if (run.signal.aborted) throw new ProcessingCancelled();
            const message = errorMessage(error);
            logger.warn('Transcribing the video failed', 'Plugin', { videoId: run.videoId, error: message });
            return { why: `🎙️ Transcribing the audio failed too — ${message}` };
        }
    }

    /**
     * Providers to try, in try order. Each `processWith` call runs with
     * fallback disabled so the failures stay attributable here instead of being
     * swallowed inside the AI service.
     */
    private buildProviderChain(
        providerName: string | undefined,
        aiService: AIService,
        enableFallback: boolean,
    ): string[] {
        const names = aiService.getProviderNames();
        if (!enableFallback) return providerName ? [providerName] : names.slice(0, 1);
        if (!providerName) return names;
        return [providerName, ...names.filter(name => name !== providerName)];
    }

    private async openFileByPath(filePath: string): Promise<void> {
        try {
            await new Promise(resolve => setTimeout(resolve, 300));
            const cleanPath = filePath.startsWith('/') ? filePath.substring(1) : filePath;
            const file = this.app.vault.getAbstractFileByPath(cleanPath);

            if (!file || !(file instanceof TFile)) {
                throw new Error(`File not found at path: ${cleanPath}`);
            }

            await this.openFileInNewTab(file);
        } catch (error) {
            handleError(error as Error, 'Opening file by path');
            throw error;
        }
    }

    private async openFileInNewTab(file: TFile): Promise<void> {
        try {
            const leaf = this.app.workspace.getLeaf('tab');
            await leaf.openFile(file);
            this.app.workspace.setActiveLeaf(leaf);
            new Notice(`📂 Opened: ${file.name}`);
        } catch {
            try {
                const currentLeaf = this.app.workspace.getLeaf(false);
                await currentLeaf.openFile(file);
                new Notice(`📂 Opened: ${file.name}`);
            } catch (fallbackError) {
                handleError(fallbackError as Error, 'Opening file in current tab');
                new Notice(`Note saved as "${file.name}" but could not auto-open. Please open manually.`);
            }
        }
    }

    private async handleSettingsChange(newSettings: YouTubePluginSettings): Promise<void> {
        try {
            this._settings = { ...newSettings };
            await this.saveSettings();
            await this.serviceContainer?.updateSettings(this._settings);
            this.urlHandler?.updateSettings(this._settings);
        } catch (error) {
            handleError(error as Error, 'Settings update');
            throw error;
        }
    }

    private async loadSettings(): Promise<void> {
        const loadedData = await this.loadData();
        // data.json holds plaintext API keys and processing history — log a
        // redacted summary, never the object itself.
        logger.debug('[YT-CLIPPER] Settings loaded from data.json:', 'Plugin', redactPluginData(loadedData));
        // data.json also holds the processing history, which ProcessingHistoryService
        // owns. Keep it out of `_settings`: a load-time copy riding along here would be
        // written back by every later saveSettings() and erase newer history entries.
        const settingsData: Record<string, unknown> = { ...((loadedData ?? {}) as Record<string, unknown>) };
        delete settingsData[PROCESSING_HISTORY_KEY];
        this._settings = Object.assign({}, DEFAULT_SETTINGS, settingsData);

        // Older versions kept API-key bookkeeping in localStorage; nothing reads it now.
        SecureConfigService.removeLegacyKeyMetadata();

        logger.debug('[YT-CLIPPER] Settings after merge:', 'Plugin', redactPluginData(this._settings));
    }

    private async saveSettings(): Promise<void> {
        // Join the shared plugin-data lock: `saveData` replaces the whole
        // data.json, and `_settings` holds the snapshot taken at load time —
        // writing it verbatim would revert history entries
        // ProcessingHistoryService added since startup. Re-read under the
        // lock, let the history key pass through from the fresh read (that
        // service owns it exclusively), and overlay the settings on top.
        await withPluginDataLock(async () => {
            const fresh = ((await this.loadData()) as Record<string, unknown> | null) ?? {};
            const settings: Record<string, unknown> = { ...this._settings };
            delete settings[PROCESSING_HISTORY_KEY];
            await this.saveData({ ...fresh, ...settings });
        });
    }

    private async safeOperation<T>(operation: () => Promise<T>, operationName: string): Promise<T | null> {
        if (this.isUnloading) {
            logger.warn(`Attempted ${operationName} during plugin unload - skipping`, 'Plugin');
            return null;
        }

        const opId = ++this.operationCount;
        logger.info(`Starting operation ${opId}: ${operationName}`, 'Plugin');

        try {
            const result = await operation();
            logger.info(`Completed operation ${opId}: ${operationName}`, 'Plugin');
            return result;
        } catch (error) {
            logger.error(`Failed operation ${opId}: ${operationName}`, 'Plugin', {
                error: error instanceof Error ? error.message : String(error),
            });
            handleError(error as Error, operationName);
            return null;
        }
    }

    getServiceContainer(): ServiceContainer | undefined {
        return this.serviceContainer;
    }

    // Expose services for testing and external access
    getUrlHandler(): UrlHandler | undefined {
        return this.urlHandler;
    }

    // Public method to get current settings
    getCurrentSettings(): YouTubePluginSettings {
        return { ...this._settings };
    }

    // Public getter for settings (used by settings tab)
    get settings(): YouTubePluginSettings {
        return this._settings;
    }
}
