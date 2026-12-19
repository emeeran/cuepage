import { handleError } from './services/error-handler';
import { errorMessage, logger, LogLevel, setLogLevel } from './services/logger';
import { UserPreferencesService } from './services/user-preferences-service';
import { ProcessingOptions, ProcessingResult, YouTubePluginSettings } from './types';
import { ServiceContainer } from './services/service-container';
import { UrlHandler, UrlDetectionResult } from './services/url-handler';
import { ValidationUtils } from './validation';
import { YouTubeSettingsTab } from './settings-tab';
import { YouTubeUrlModal, YouTubeUrlModalOptions } from './components/features/youtube';
import { ProcessingHistoryService, PROCESSING_HISTORY_KEY, withPluginDataLock } from './services/processing-history';
import { SecureConfigService } from './secure-config';
import { processVideo } from './pipeline/process-video';
import type { ProcessRunOptions } from './pipeline/run-context';
import { redactPluginData } from './redact-plugin-data';
import { Notice, Plugin, TFile } from 'obsidian';
import { DEFAULT_SETTINGS } from './constants/defaults';

// Re-exported for the settings tab and the test suite's parity guard.
export { DEFAULT_SETTINGS };

const PLUGIN_PREFIX = 'ytp';

export default class YoutubeClipperPlugin extends Plugin {
    /** The live settings (Obsidian's `Plugin.settings` slot, which the settings tab reads). */
    settings: YouTubePluginSettings = DEFAULT_SETTINGS;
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

        // Modal preferences (theme, last format, …) are kept per vault.
        UserPreferencesService.useStorage(this.app);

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
        this.serviceContainer = new ServiceContainer(this.settings, this.app, this.manifest.dir);
        this.urlHandler = new UrlHandler(this.app, this.settings, this.handleUrlDetection.bind(this));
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

    private async openYouTubeUrlModal(initialUrl?: string): Promise<void> {
        logger.debug('[YT-CLIPPER] openYouTubeUrlModal called', 'Plugin', { initialUrl });
        if (this.isUnloading) {
            logger.info('Plugin is unloading, ignoring modal request');
            return;
        }

        try {
            if (!this.serviceContainer) return;

            const modal = new YouTubeUrlModal(this.app, this.buildModalOptions(this.serviceContainer, initialUrl));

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

    /** Everything the URL modal needs from the plugin: callbacks into the pipeline, model refresh, defaults. */
    private buildModalOptions(container: ServiceContainer, initialUrl?: string): YouTubeUrlModalOptions {
        const aiService = container.aiService;
        // Use cached models if available, modal will auto-fetch from API on open
        const modelOptionsMap: Record<string, string[]> = this.settings.modelOptionsCache ?? {};
        return {
            onProcess: (url: string, runOptions?: ProcessingOptions) => this.processYouTubeVideo(url, runOptions),
            onOpenFile: this.openFileByPath.bind(this),
            ...(initialUrl && { initialUrl }),
            providers: aiService ? aiService.getProviderNames() : [],
            defaultMaxTokens: this.settings.defaultMaxTokens,
            defaultTemperature: this.settings.defaultTemperature,
            modelOptions: modelOptionsMap,
            fetchModels: () => this.refreshAllModels(modelOptionsMap),
            fetchModelsForProvider: (provider: string, forceRefresh = false) =>
                this.refreshProviderModels(provider, forceRefresh),
            enableAutoFallback: this.settings.enableAutoFallback ?? true,
            onModalClosed: () => {
                this.modalOpen = false;
            },
        };
    }

    /** Live-refresh every provider's model list and cache it; the cached list stands on failure. */
    private async refreshAllModels(cached: Record<string, string[]>): Promise<Record<string, string[]>> {
        try {
            if (!this.serviceContainer) return cached;
            const map = await this.serviceContainer.aiService.fetchLatestModels();
            this.settings.modelOptionsCache = map;

            await this.saveSettings();
            return map;
        } catch (error) {
            logger.warn(`Model list refresh failed, keeping cached list: ${errorMessage(error)}`, 'Plugin');
            return cached;
        }
    }

    /** Live-refresh one provider's model list and cache it when non-empty. */
    private async refreshProviderModels(provider: string, forceRefresh: boolean): Promise<string[]> {
        try {
            if (!this.serviceContainer) return [];
            const models = await this.serviceContainer.aiService.fetchLatestModelsForProvider(provider, forceRefresh);
            if (models && models.length > 0) {
                // Update model cache
                this.settings.modelOptionsCache = { ...this.settings.modelOptionsCache, [provider]: models };

                await this.saveSettings();
            }
            return models;
        } catch (error) {
            logger.warn(`Model list refresh failed for ${provider}: ${errorMessage(error)}`, 'Plugin');
            return [];
        }
    }

    /**
     * Turn a YouTube URL into a note in the vault.
     *
     * Never throws: every outcome — success, failure and cancellation — comes
     * back as a {@link ProcessingResult} so the caller can render it.
     *
     * `url` is the YouTube video URL; `options` carries per-run overrides,
     * the progress callback and the abort signal. The stages live in
     * `src/pipeline/`; the slots are read per call so a late-set one is seen.
     */
    processYouTubeVideo(url: string, options: ProcessRunOptions = {}): Promise<ProcessingResult> {
        return processVideo(
            {
                settings: this.settings,
                serviceContainer: this.serviceContainer,
                historyService: this.historyService,
                isUnloading: this.isUnloading,
                activeRunControllers: this.activeRunControllers,
            },
            url,
            options,
        );
    }

    private async openFileByPath(filePath: string): Promise<void> {
        try {
            await new Promise(resolve => window.setTimeout(resolve, 300));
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
            this.settings = { ...newSettings };
            await this.saveSettings();
            await this.serviceContainer?.updateSettings(this.settings);
            this.urlHandler?.updateSettings(this.settings);
        } catch (error) {
            handleError(error as Error, 'Settings update');
            throw error;
        }
    }

    private async loadSettings(): Promise<void> {
        const loadedData = (await this.loadData()) as unknown;
        // data.json holds plaintext API keys and processing history — log a
        // redacted summary, never the object itself.
        logger.debug('[YT-CLIPPER] Settings loaded from data.json:', 'Plugin', redactPluginData(loadedData));
        // data.json also holds the processing history, which ProcessingHistoryService
        // owns. Keep it out of `settings`: a load-time copy riding along here would be
        // written back by every later saveSettings() and erase newer history entries.
        const settingsData: Record<string, unknown> = { ...((loadedData ?? {}) as Record<string, unknown>) };
        delete settingsData[PROCESSING_HISTORY_KEY];
        this.settings = Object.assign({}, DEFAULT_SETTINGS, settingsData);

        // Older versions kept API-key bookkeeping in localStorage; nothing reads it now.
        SecureConfigService.removeLegacyKeyMetadata();

        logger.debug('[YT-CLIPPER] Settings after merge:', 'Plugin', redactPluginData(this.settings));
    }

    private async saveSettings(): Promise<void> {
        // Join the shared plugin-data lock: `saveData` replaces the whole
        // data.json, and `settings` holds the snapshot taken at load time —
        // writing it verbatim would revert history entries
        // ProcessingHistoryService added since startup. Re-read under the
        // lock, let the history key pass through from the fresh read (that
        // service owns it exclusively), and overlay the settings on top.
        await withPluginDataLock(async () => {
            const fresh = ((await this.loadData()) as Record<string, unknown> | null) ?? {};
            const settings: Record<string, unknown> = { ...this.settings };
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
        return { ...this.settings };
    }
}
