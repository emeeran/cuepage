import { BaseModal } from '../../common/base-modal';
import { handleError } from '../../../services/error-handler';
import { errorMessage, logger } from '../../../services/logger';
import { asyncListener } from '../../../dom';
import { MESSAGES } from '../../../constants/index';
import { BatchItemResult, ProcessingOptions, ProcessingResult, ProgressUpdate } from '../../../types';
import { UserPreferencesService } from '../../../services/user-preferences-service';
import { ValidationUtils } from '../../../validation';
import {
    buildFailureRetry,
    EMPTY_PARSED_URLS,
    extractYouTubeUrls,
    firstCreatedFilePath,
    hasTextSelection,
    isCancelledResult,
    isMultilineField,
    MAX_BATCH_URLS,
    ModalSubmission,
    parseUrlInput,
    PROGRESS_STEPS,
    resolveProgressDetail,
    stepIndexForStage,
} from './youtube-modal-utils';
import { ActionRow } from './modal-actions';
import { ModalHeader } from './modal-header';
import { OptionsSection } from './modal-options';
import { ProgressSection } from './modal-progress';
import { ModalTimers } from './modal-timers';
import { UrlSection } from './modal-url-section';
import { App, Notice } from 'obsidian';

/**
 * YouTube URL input modal component
 *
 * Runs one or many videos through the pipeline sequentially, reporting honest
 * (stage-driven) progress, and renders per-URL results with attribution. The
 * modal sequences a run and owns its state; each region of the dialog (header,
 * URL field, options, progress, actions) is its own module that builds and
 * updates its own DOM.
 */

export interface YouTubeUrlModalOptions {
    onProcess: (url: string, options?: ProcessingOptions) => Promise<ProcessingResult>;
    onOpenFile?: (filePath: string) => Promise<void>;
    /**
     * Called from the modal's onClose so the owner can release the single-modal
     * slot it claimed (see the plugin's modalOpen flag). Without this, the flag set before
     * `open()` would never clear and every later open would look like a dupe.
     */
    onModalClosed?: () => void;
    initialUrl?: string;
    providers?: string[]; // available provider names
    modelOptions?: Record<string, string[]>; // mapping providerName -> models
    defaultMaxTokens?: number;
    defaultTemperature?: number;
    fetchModels?: () => Promise<Record<string, string[]>>;
    fetchModelsForProvider?: (provider: string, forceRefresh?: boolean) => Promise<string[]>;
    // Performance settings from plugin settings
    enableAutoFallback?: boolean;
}

export class YouTubeUrlModal extends BaseModal {
    /**
     * The one modal allowed to be on screen. Ribbon, command palette, clipboard
     * watcher and the obsidian:// handler can all race to open one, and stacked
     * modals fight over the same scope handlers.
     */
    private static activeInstance?: YouTubeUrlModal;

    /** Close the open modal, if any — used on plugin unload to tear down in-flight runs. */
    static closeActiveInstance(): void {
        this.activeInstance?.close();
    }

    // Timers that outlive a single render must all be reachable from onClose,
    // otherwise they fire against a DOM that no longer exists.
    private readonly timers = new ModalTimers();
    private readonly header: ModalHeader;
    private readonly urlSection = new UrlSection(this.timers);
    private readonly optionsSection: OptionsSection;
    private readonly progress = new ProgressSection();
    private readonly actions = new ActionRow(this.timers);

    private copyErrorButton?: HTMLButtonElement;
    private isProcessing = false;
    private processedFilePath?: string;

    // Run state
    private abortController?: AbortController;
    private results: BatchItemResult[] = [];
    private lastRun?: ModalSubmission;
    private runPrefix = '';
    private lastErrorMessage = '';

    constructor(
        app: App,
        private options: YouTubeUrlModalOptions,
    ) {
        super(app);
        UserPreferencesService.useStorage(app);

        // Load smart defaults from user preferences
        const smartDefaults = UserPreferencesService.getSmartDefaultPerformanceSettings();
        const lastProvider = UserPreferencesService.getSmartDefaultProvider() ?? 'Google Gemini';
        const lastFormat = UserPreferencesService.getSmartDefaultFormat() ?? 'executive-summary';

        const preferredModel = UserPreferencesService.getPreference('preferredModel');
        const lastModel = UserPreferencesService.getPreference('lastModel');

        // The alias auto-tracks Google's newest flash-lite (the economical
        // tier) and, starting with "flash", matches the provider's
        // video-capability regex — so fileData ingestion still applies.
        const model = preferredModel ?? lastModel ?? 'gemini-flash-lite-latest';

        this.header = new ModalHeader(app, this.modalEl);
        this.optionsSection = new OptionsSection(
            options,
            { format: lastFormat, provider: lastProvider, model },
            this.timers,
        );
        this.urlSection.setUrl(options.initialUrl ?? '');

        UserPreferencesService.updateLastUsed({
            format: lastFormat,
            provider: lastProvider,
            model,
            performanceMode: smartDefaults.mode,
            parallelProcessing: smartDefaults.parallel,
            multimodal: smartDefaults.multimodal,
        });
    }

    /** The provider dropdown, once built (read by specs to check what it offers). */
    get providerSelect(): HTMLSelectElement | undefined {
        return this.optionsSection.providerSelect;
    }

    onOpen(): void {
        logger.debug('[YT-CLIPPER] YouTubeUrlModal.onOpen called', 'Modal');
        const incumbent = YouTubeUrlModal.activeInstance;
        if (incumbent && incumbent !== this) {
            // Ribbon, command palette and clipboard intake can all fire in the
            // same tick; a second modal would only fight over the first one's
            // scope handlers, so refuse it instead of stacking.
            logger.warn('[YT-CLIPPER] A YouTube modal is already open — ignoring duplicate open', 'Modal');
            new Notice('📝 YouTube to Note is already open — finish or close that one first.');
            // Obsidian is still mid-open() here, so the close has to wait for it
            // to finish before the backdrop can be torn down cleanly.
            this.timers.later(() => this.close(), 0);
            return;
        }
        YouTubeUrlModal.activeInstance = this;

        try {
            this.createModalContent();
            this.setupEventHandlers();
            this.setupKeyboardShortcuts();
            void this.optionsSection.refreshModels();
            this.focusInitialControl();
        } catch (error) {
            logger.error('[YT-CLIPPER] Error in onOpen:', 'Modal', { error });
            throw error;
        }
    }

    /** A valid pre-filled URL puts focus on Create note; anything else on the URL field. */
    private focusInitialControl(): void {
        const initialUrl = this.options.initialUrl;
        if (initialUrl) {
            this.setUrl(initialUrl);
            if (ValidationUtils.isValidYouTubeUrl(initialUrl.trim())) {
                this.actions.focusProcess();
                return;
            }
        }
        this.urlSection.focus();
    }

    private createModalContent(): void {
        try {
            this.contentEl.empty();
            this.contentEl.addClass('ytc-modal-content-wrapper');

            this.header.mount(this.contentEl);
            this.urlSection.render(
                this.contentEl,
                () => this.updateProcessButtonState(),
                () => void this.handleSmartPaste(),
            );
            this.optionsSection.render(this.contentEl);
            this.progress.render(this.contentEl);
            this.actions.render(this.contentEl, {
                onCancel: () => this.cancelAndClose(),
                onCopyPath: asyncListener(() => this.handleCopyPath(), 'Modal'),
                onOpen: asyncListener(() => this.handleOpenFile(), 'Modal'),
                onNew: () => this.showInputState(),
                onProcess: asyncListener(() => this.handleProcess(), 'Modal'),
            });
            this.updateProcessButtonState();

            this.optionsSection.updateModelDropdown(this.options.modelOptions ?? {});
        } catch (error) {
            logger.error('[YT-CLIPPER] Error in createModalContent:', 'Modal', { error });
            throw error;
        }
    }

    private cancelAndClose(): void {
        if (this.isProcessing) {
            this.abortController?.abort();
        }
        this.close();
    }

    private showInputState(): void {
        this.isProcessing = false;
        this.progress.stopTimer();
        this.actions.showIdle();
        this.urlSection.reset();
        this.header.setTitle(MESSAGES.MODALS.PROCESS_VIDEO);
        this.progress.setVisible(false);
        this.progress.clearResults();
        this.copyErrorButton = undefined;
        this.lastErrorMessage = '';
        this.results = [];
        this.lastRun = undefined;
        this.processedFilePath = '';
        this.updateProcessButtonState();
        this.urlSection.focus();
    }

    private setupEventHandlers(): void {
        this.scope.register([], 'Enter', () => {
            // In a multi-line field Enter means "new line" — starting a run
            // instead would make the instructions box impossible to type in.
            if (isMultilineField(activeDocument.activeElement)) return true;

            this.actions.clickProcess();
            return false;
        });

        this.scope.register([], 'Escape', () => {
            this.close();
            return false;
        });

        this.scope.register(['Mod'], 'o', () => {
            if (this.actions.showingResultButtons) {
                void this.handleOpenFile();
            }
            return false;
        });

        this.scope.register(['Mod'], 'c', () => {
            // Selected text must stay copyable — only offer the note path when
            // there is nothing selected to copy instead.
            if (hasTextSelection()) return true;

            if (!this.urlSection.isFocused() && this.processedFilePath) {
                void this.handleCopyPath();
                return false;
            }
            return true;
        });

        this.scope.register(['Mod', 'Shift'], 'v', async () => {
            await this.pasteFromClipboardAndRun();
            return false;
        });
    }

    /** Mod+Shift+V: take the clipboard's YouTube links and start straight away. */
    private async pasteFromClipboardAndRun(): Promise<void> {
        try {
            const clipText = await navigator.clipboard.readText();
            const urls = extractYouTubeUrls(clipText);
            if (urls.length > 0) {
                this.setUrl(urls.join(' '));
                this.updateProcessButtonState();
                this.actions.clickProcess();
            }
        } catch (error) {
            // Typically the clipboard permission was denied — nothing to paste.
            logger.debug('Clipboard read failed', 'Modal', { error: errorMessage(error) });
        }
    }

    private setupKeyboardShortcuts(): void {
        this.scope.register(['Mod'], 'Enter', () => {
            this.actions.clickProcess();
            return false;
        });
    }

    private updateProcessButtonState(): void {
        const parsed = parseUrlInput(this.urlSection.url);
        this.actions.setProcessDisabled(parsed.urls.length === 0 || this.isProcessing);
        this.urlSection.refresh(parsed);
    }

    private setUrl(url: string): void {
        this.urlSection.setUrl(url);
        this.updateProcessButtonState();
    }

    /**
     * Paste from clipboard, pulling YouTube URLs out of surrounding prose
     * ('see https://youtu.be/x here') as well as plain single URLs.
     */
    private async handleSmartPaste(): Promise<void> {
        try {
            const text = await navigator.clipboard.readText();
            const urls = extractYouTubeUrls(text);

            if (urls.length === 0) {
                new Notice('No YouTube URL found in clipboard');
                this.urlSection.focus();
                return;
            }

            this.setUrl(urls.join(' '));

            if (ValidationUtils.isValidYouTubeUrl(text.trim())) {
                new Notice('YouTube URL detected and pasted!');
            } else if (urls.length === 1) {
                new Notice('YouTube URL extracted from clipboard!');
            } else {
                new Notice(`🎬 ${urls.length} YouTube URLs extracted from clipboard!`);
            }

            if (!this.isProcessing && this.actions.canProcess) {
                this.actions.focusProcess();
            } else {
                this.urlSection.focus();
            }
        } catch {
            new Notice('Could not access clipboard');
        }
    }

    private async handleProcess(): Promise<void> {
        if (this.isProcessing) return;

        const url = this.urlSection.url;
        const parsed = parseUrlInput(url);
        if (parsed.urls.length === 0) {
            new Notice(url.trim() ? MESSAGES.ERRORS.INVALID_URL : MESSAGES.ERRORS.ENTER_URL);
            this.urlSection.focus();
            return;
        }

        if (parsed.droppedCount > 0) {
            // Never silently shorten a batch the user pasted in good faith.
            new Notice(
                `🚫 ${MAX_BATCH_URLS}-video limit — ${parsed.droppedCount} URL${parsed.droppedCount === 1 ? '' : 's'} will not be processed.`,
            );
        }

        const selection = this.optionsSection.snapshot();
        const submission: ModalSubmission = {
            urls: parsed.urls,
            format: selection.format,
            providerName: selection.provider,
            model: selection.model,
            instructions: this.optionsSection.instructions.value,
        };
        this.lastRun = submission;

        await this.runSubmission(submission);
    }

    /**
     * Run every URL of a submission, one at a time, sharing the progress UI.
     *
     * `preserved` carries earlier successes into the run (a failures-only retry
     * passes them back in) so the batch view keeps showing what already saved.
     */
    private async runSubmission(submission: ModalSubmission, preserved: BatchItemResult[] = []): Promise<void> {
        this.abortController = new AbortController();
        this.results = [...preserved];
        this.processedFilePath = firstCreatedFilePath(preserved);
        this.runPrefix = submission.urls.length > 1 ? `1/${submission.urls.length}: ` : '';
        this.showProcessingState(submission.urls.length);

        for (let index = 0; index < submission.urls.length; index++) {
            if (await this.processNext(index, submission)) {
                this.showCancelledState();
                return;
            }
        }

        const firstFailure = this.results.find(item => !item.result.success);
        if (firstFailure) {
            // Whatever did succeed stays reachable (Open / Copy Path) from the
            // error view instead of being lost with the run.
            this.processedFilePath = firstCreatedFilePath(this.results);
            this.showErrorState(new Error(firstFailure.result.error ?? MESSAGES.ERRORS.AI_PROCESSING('failed')));
            return;
        }

        this.showCompletionState();
    }

    /** Runs the URL at `index`; returns true when the run was cancelled and must stop. */
    private async processNext(index: number, submission: ModalSubmission): Promise<boolean> {
        if (this.abortController?.signal.aborted) return true;

        const url = submission.urls[index];
        if (!url) return false;

        this.runPrefix = submission.urls.length > 1 ? `${index + 1}/${submission.urls.length}: ` : '';
        this.progress.resetStages();

        const result = await this.processOne(url, submission);
        this.results.push({ url, result });

        return !result.success && this.isCancellation(result);
    }

    /** Never throws — a pipeline failure becomes a failed ProcessingResult. */
    private async processOne(url: string, submission: ModalSubmission): Promise<ProcessingResult> {
        try {
            return await this.options.onProcess(url, {
                format: submission.format,
                providerName: submission.providerName,
                model: submission.model,
                userInstructions: submission.instructions,
                onProgress: update => this.handleProgressUpdate(update),
                signal: this.abortController?.signal,
            });
        } catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
    }

    private isCancellation(result: ProcessingResult): boolean {
        return isCancelledResult(result.error, this.abortController?.signal.aborted === true);
    }

    private handleProgressUpdate(update: ProgressUpdate): void {
        const stepIndex = stepIndexForStage(update.stage);
        this.progress.setActiveStep(stepIndex);
        this.progress.setText(`${this.runPrefix}${resolveProgressDetail(update)}`);
        this.progress.setBar(stepIndex, update.percent);
    }

    private showProcessingState(videoCount: number): void {
        this.isProcessing = true;
        this.progress.setVisible(true);
        this.progress.clearResults();
        this.copyErrorButton = undefined;
        this.urlSection.setDisabled(true);
        this.actions.showBusy();
        if (videoCount > 1) {
            this.header.setTitle(`⏳ Processing ${videoCount} videos…`);
        }

        this.progress.resetStages();
        this.progress.setText(`${this.runPrefix}Starting…`);
        this.progress.startTimer();
    }

    private showCompletionState(): void {
        this.isProcessing = false;
        this.progress.stopTimer();
        this.progress.markAllDone();
        this.progress.setBar(PROGRESS_STEPS.length, 100);

        this.urlSection.reset();
        this.urlSection.showCountHint(EMPTY_PARSED_URLS);
        this.actions.showDone();

        const lastCreated = [...this.results].reverse().find(item => item.result.filePath)?.result.filePath;
        if (lastCreated) {
            this.processedFilePath = lastCreated;
        }

        const count = this.results.length;
        this.header.setTitle(count > 1 ? `✅ ${count} Videos Processed!` : '✅ Video Processed Successfully!');
        this.urlSection.setValidationMessage(
            count > 1
                ? 'Notes saved. Open any of them below or process more videos.'
                : 'Note saved. You can open it now or process another video.',
            'success',
        );

        this.progress.showSuccess(this.results, path => void this.openNote(path));
        this.urlSection.focus();
    }

    private showErrorState(error: Error): void {
        this.isProcessing = false;
        this.progress.stopTimer();
        this.lastErrorMessage = error.message;

        this.urlSection.setDisabled(false);
        this.actions.showIdle();
        this.progress.setVisible(true);
        this.header.setTitle('❌ Processing Failed');

        // The error is shown once, in the result box — not echoed in the status line.
        // The step that was running is where it stopped.
        this.progress.failActiveStep();
        this.progress.setText(`${this.runPrefix}Stopped`);
        this.urlSection.setValidationMessage('', 'info');
        this.copyErrorButton = this.progress.showFailure(
            this.results,
            this.lastErrorMessage,
            {
                onRetry: () => void this.handleRetry(),
                onRetryAll: () => void this.handleRetryAll(),
                onCopyError: () => void this.handleCopyError(),
            },
            path => void this.openNote(path),
        );
    }

    private showCancelledState(): void {
        this.isProcessing = false;
        this.progress.stopTimer();
        this.progress.setVisible(false);
        this.urlSection.setDisabled(false);
        this.actions.showIdle();
        // Deliberately no error Notice — cancelling is not a failure.
        this.urlSection.setValidationMessage('⏹️ Processing cancelled.', 'info');
    }

    /** Re-run only the failed URLs of the last run, keeping what already saved. */
    private async handleRetry(): Promise<void> {
        if (!this.lastRun || this.isProcessing) return;

        const submission = buildFailureRetry(this.lastRun, this.results);
        if (!submission) {
            new Notice('🎉 Nothing left to retry — every video already succeeded.');
            return;
        }

        this.optionsSection.applySubmission(submission);
        await this.runSubmission(
            submission,
            this.results.filter(item => item.result.success),
        );
    }

    /** Re-run the exact same submission (same URLs, format, model, instructions). */
    private async handleRetryAll(): Promise<void> {
        if (!this.lastRun || this.isProcessing || this.lastRun.urls.length === 0) return;
        this.optionsSection.applySubmission(this.lastRun);
        await this.runSubmission(this.lastRun);
    }

    private async handleCopyError(): Promise<void> {
        try {
            await navigator.clipboard.writeText(this.lastErrorMessage);
            this.flashButtonLabel(this.copyErrorButton, '✅ Copied!');
        } catch (error) {
            // Obsidian always has the async Clipboard API; a failure here is a
            // denied permission, which the deprecated execCommand path could not fix.
            logger.debug('Could not copy the error message', 'Modal', { error: errorMessage(error) });
            new Notice('❌ Could not copy the error message');
        }
    }

    private flashButtonLabel(button: HTMLButtonElement | undefined, text: string): void {
        if (!button) return;
        const original = Array.from(button.childNodes);
        button.textContent = text;
        this.timers.later(() => {
            if (button.isConnected) {
                button.replaceChildren(...original);
            }
        }, 1500);
    }

    /** Open a note from a result link (opened through onOpenFile). */
    private async openNote(filePath: string): Promise<void> {
        if (!this.options.onOpenFile) return;
        try {
            await this.options.onOpenFile(filePath);
        } catch (error) {
            handleError(error as Error, 'Opening file');
        }
    }

    private async handleOpenFile(): Promise<void> {
        if (this.processedFilePath && this.options.onOpenFile) {
            try {
                await this.options.onOpenFile(this.processedFilePath);
                this.close();
            } catch (error) {
                handleError(error as Error, 'Opening file');
            }
        }
    }

    private async handleCopyPath(): Promise<void> {
        if (!this.processedFilePath) return;
        try {
            await navigator.clipboard.writeText(this.processedFilePath);
            this.actions.flashCopied();
        } catch (error) {
            handleError(error as Error, 'Copying path to clipboard');
        }
    }

    onClose(): void {
        this.header.dispose();
        this.progress.stopTimer();
        this.timers.clearAll();
        // Abort (and keep) the controller so an in-flight run stops instead of
        // marching on against a DOM that no longer exists.
        this.abortController?.abort();
        if (YouTubeUrlModal.activeInstance === this) {
            YouTubeUrlModal.activeInstance = undefined;
        }
        // Hand the single-modal slot back (the plugin's modalOpen flag) before the DOM goes.
        this.options.onModalClosed?.();
        super.onClose();
    }
}
