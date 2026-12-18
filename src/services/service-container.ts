import { App } from 'obsidian';
import { AIPromptService } from './prompt-service';
import { AIService } from './ai-service';
import { GeminiProvider } from '../ai/gemini';
import { GroqProvider } from '../ai/groq';
import { HuggingFaceProvider } from '../ai/huggingface';
import { MemoryCacheService } from './cache/memory-cache';
import { TranscriptDiskCache } from './transcript-cache';
import { VideoTranscriptionService } from './video-transcription';
import { ObsidianFileService } from '../obsidian-file';
import { OllamaProvider } from '../ai/ollama';
import { OllamaCloudProvider } from '../ai/ollama-cloud';
import { OpenRouterProvider } from '../ai/openrouter';
import { YouTubeVideoService } from '../video-data';
import { YouTubePluginSettings, AIProvider } from '../types';
import { AI_MODELS } from '../ai/api';
import { SecureConfigService } from '../secure-config';

/**
 * Simplified service container for the YouTube to Note plugin
 */
export class ServiceContainer {
    private _aiService?: AIService;
    private _videoService?: YouTubeVideoService;
    private _fileService?: ObsidianFileService;
    private _cacheService?: MemoryCacheService;
    private _promptService?: AIPromptService;
    private _transcriptDiskCache?: TranscriptDiskCache;
    private _transcriptionService?: VideoTranscriptionService;

    constructor(
        private settings: YouTubePluginSettings,
        private app: App,
        /**
         * Plugin folder relative to the vault root (`manifest.dir`). Optional —
         * when omitted the transcript disk cache falls back to the manifest id
         * constant. main.ts should pass `this.manifest.dir`.
         */
        private pluginDir?: string,
    ) {}

    get aiService(): AIService {
        if (this._aiService) return this._aiService;

        // Resolve keys centrally through SecureConfigService so that legacy
        // obfuscated values and environment variables are both handled.
        const secure = new SecureConfigService(this.settings);

        const providers: AIProvider[] = [];

        // Provider priority: Groq (fast, reliable) > Gemini (multimodal) > OpenRouter > Ollama Cloud > HuggingFace > Ollama Local
        const groqKey = secure.getApiKey('groqApiKey');
        if (groqKey) {
            providers.push(new GroqProvider(groqKey));
        }

        const geminiKey = secure.getApiKey('geminiApiKey');
        if (geminiKey) {
            providers.push(new GeminiProvider(geminiKey));
        }

        const openRouterKey = secure.getApiKey('openRouterApiKey');
        if (openRouterKey) {
            providers.push(new OpenRouterProvider(openRouterKey));
        }

        const ollamaCloudKey = secure.getApiKey('ollamaApiKey');
        if (ollamaCloudKey) {
            providers.push(new OllamaCloudProvider(ollamaCloudKey, AI_MODELS.OLLAMA_CLOUD));
        }

        const huggingFaceKey = secure.getApiKey('huggingFaceApiKey');
        if (huggingFaceKey) {
            providers.push(new HuggingFaceProvider(huggingFaceKey));
        }

        // Ollama local (always available, lowest priority)
        providers.push(
            new OllamaProvider(
                ollamaCloudKey || '',
                undefined,
                undefined,
                this.settings.ollamaEndpoint || 'http://localhost:11434',
            ),
        );

        this._aiService = new AIService(providers);
        return this._aiService;
    }

    get videoService(): YouTubeVideoService {
        this._videoService ??= new YouTubeVideoService(this.cacheService, {
            // Read settings lazily so toggles (e.g. persistTranscriptCache)
            // take effect without rebuilding the service.
            getSettings: () => this.settings,
            diskCache: this.transcriptDiskCache,
        });
        return this._videoService;
    }

    /**
     * Transcribes videos whose captions can't be fetched. Not rebuilt with the
     * AI service: it looks the transcribing provider up on every call.
     */
    get transcriptionService(): VideoTranscriptionService {
        this._transcriptionService ??= new VideoTranscriptionService({
            getTranscriber: () => this.aiService.getVideoTranscriber(),
            cache: this.cacheService,
            diskCache: this.transcriptDiskCache,
            persistToDisk: () => this.settings.persistTranscriptCache === true,
        });
        return this._transcriptionService;
    }

    /**
     * Shared on-disk transcript cache. Opt-in: nothing touches the disk unless
     * `settings.persistTranscriptCache` is true when a transcript is fetched.
     */
    private get transcriptDiskCache(): TranscriptDiskCache {
        this._transcriptDiskCache ??= new TranscriptDiskCache(this.app, this.pluginDir);
        return this._transcriptDiskCache;
    }

    /**
     * Delete every persisted transcript. Hook this to an explicit settings
     * action or command — NOT to plugin unload, which would erase the cache
     * the setting exists to preserve across Obsidian reloads.
     */
    async clearTranscriptCache(): Promise<void> {
        await this.transcriptDiskCache.clear();
        // The in-memory tier holds 7-day entries — leaving it live would hand
        // the identical transcript back after the user asked for a refetch.
        this.cacheService?.clear();
    }

    get fileService(): ObsidianFileService {
        this._fileService ??= new ObsidianFileService(this.app);
        return this._fileService;
    }

    get cacheService(): MemoryCacheService {
        this._cacheService ??= new MemoryCacheService();
        return this._cacheService;
    }

    get promptService(): AIPromptService {
        this._promptService ??= new AIPromptService();
        return this._promptService;
    }

    /**
     * Update settings and recreate dependent services
     */
    async updateSettings(newSettings: YouTubePluginSettings): Promise<void> {
        this.settings = newSettings;

        // Clear AI service to pick up new API keys
        this._aiService = undefined;
        this._videoService = undefined;
    }

    /**
     * Clear all services (called on plugin unload)
     */
    clearServices(): void {
        // Cleanup individual services
        if (this._aiService && typeof this._aiService.cleanup === 'function') {
            this._aiService.cleanup();
        }
        this._cacheService?.clear();

        this._aiService = undefined;
        this._videoService = undefined;
        this._fileService = undefined;
        this._cacheService = undefined;
        this._promptService = undefined;
        this._transcriptionService = undefined;
        // The disk cache is intentionally NOT cleared here: it exists to spare
        // YouTube refetches across reloads. Use clearTranscriptCache() instead.
    }
}
