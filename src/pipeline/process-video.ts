import { Notice } from 'obsidian';
import { MESSAGES } from '../constants/index';
import { errorMessage, logger } from '../services/logger';
import type { AIService } from '../services/ai-service';
import type { AIPromptService } from '../services/prompt-service';
import type { ServiceContainer } from '../services/service-container';
import { resolveGenerationParams } from '../templates/format-config';
import type { AIResponse, ProcessingResult, VideoData } from '../types';
import { ValidationUtils } from '../validation';
import { AllProvidersFailed, checkReplyShape, runProviderChain, type ChainOutcome } from './ai-stage';
import {
    ProcessingCancelled,
    type PipelineDeps,
    type ProcessRunOptions,
    type ProgressFn,
    type RunContext,
} from './run-context';
import { obtainTranscript, type ResolvedTranscript } from './transcript-stage';
import { transcriptTrimmedWarning } from './warnings';

type ReadyTranscript = Extract<ResolvedTranscript, { ok: true }>;

/** What the prompt, AI and save stages share about the video once its transcript is in. */
interface NoteInputs {
    videoId: string;
    videoData: VideoData;
    transcript: ReadyTranscript;
    /** Only handed over when timestamp links are enabled. */
    segments: ReadyTranscript['segments'];
    /**
     * A transcript Gemini made from the video already holds its audio, so the
     * video is not attached again: that would re-spend input tokens — often
     * the free tier's per-minute quota — on the same speech.
     */
    attachVideo: boolean;
}

/** Per-request generation parameters, after the format has had its say. */
interface Generation {
    maxTokens: number;
    temperature: number;
}

/** Wrap the caller's progress callback so a throwing listener cannot fail the run. */
function safeProgress(onProgress: ProcessRunOptions['onProgress']): ProgressFn {
    return (stage, detail) => {
        if (!onProgress) return;
        try {
            onProgress({ stage, detail });
        } catch (error) {
            logger.warn('Progress callback failed', 'Plugin', { error: errorMessage(error) });
        }
    };
}

/** Validate configuration and return the service container, or throw. */
function requireServices(deps: PipelineDeps): ServiceContainer {
    const validation = ValidationUtils.validateSettings(deps.settings as unknown as Record<string, unknown>);
    if (!validation.isValid) {
        throw new Error(`Configuration invalid: ${validation.errors.join(', ')}`);
    }
    if (!deps.serviceContainer) throw new Error('Service container not initialized');
    return deps.serviceContainer;
}

/** Duplicate check, before any AI work. Warn and continue — never block. */
function noteDuplicate(ctx: RunContext, videoId: string): void {
    const existing = ctx.deps.historyService?.find(videoId);
    if (!existing || ctx.deps.settings.warnOnDuplicates === false) return;
    ctx.result.duplicateOfPath = existing.filePath;
    const processedOn = new Date(existing.processedAt);
    const when = Number.isNaN(processedOn.getTime()) ? 'an unknown date' : processedOn.toLocaleDateString();
    ctx.warnings.push(`This video was already processed on ${when} — a duplicate note may be created`);
    new Notice(`ℹ️ Duplicate: this video was already processed on ${when}.`);
}

function buildPrompt(ctx: RunContext, promptService: AIPromptService, note: NoteInputs): string {
    const { settings } = ctx.deps;
    const { options } = ctx;
    ctx.progress('prompt', 'Building prompt…');
    return promptService.createAnalysisPrompt({
        videoData: note.videoData,
        videoUrl: ctx.url,
        format: ctx.format,
        transcript: note.transcript.fullText,
        segments: note.segments,
        performanceMode: options.performanceMode ?? settings.performanceMode ?? 'balanced',
        providerName: options.providerName,
        videoAttached: note.attachVideo,
        userInstructions: options.userInstructions,
        customPrompts: settings.customPrompts,
        // Set as soon as PromptService trims the transcript to this format's
        // budget — the real numbers, not a guess.
        onTruncated: info => {
            ctx.result.transcriptTruncated = true;
            ctx.warnings.push(transcriptTrimmedWarning(info));
        },
    });
}

/**
 * Per-request generation parameters travel with the request, so two concurrent
 * runs cannot clobber each other's provider state. The format raises the
 * output budget when its skeleton needs more room and caps the temperature
 * where it must stay faithful to the source.
 */
function generationFor(ctx: RunContext, transcript: ReadyTranscript): Generation {
    const { settings } = ctx.deps;
    return resolveGenerationParams(
        ctx.format,
        {
            maxTokens: ctx.options.maxTokens ?? settings.defaultMaxTokens,
            temperature: ctx.options.temperature ?? settings.defaultTemperature,
        },
        transcript.fullText?.length ?? 0,
    );
}

/** Attribute the kept reply: who answered, who failed first, and whether the reply looks incomplete. */
function recordAnswer(ctx: RunContext, outcome: ChainOutcome, maxTokens: number): void {
    const { response, failedProviders, outputTruncated } = outcome;
    const { result } = ctx;
    logger.info('AI Response received', 'AIService', {
        provider: response.provider,
        model: response.model,
        contentLength: response.content?.length ?? 0,
    });
    result.providerUsed = response.provider;
    result.modelUsed = response.model;
    if (failedProviders.length > 0) {
        result.failedProviders = failedProviders;
        ctx.warnings.push(`⚠️ Fell back to ${response.provider} after ${failedProviders.join(', ')} failed.`);
    }
    checkReplyShape(
        ctx.deps.settings,
        { content: response.content, format: ctx.format, outputTruncated, maxTokens },
        ctx.warnings,
    );
}

/** Run the provider chain and record who answered, who failed, and any shape warnings. */
async function generateNote(
    ctx: RunContext,
    aiService: AIService,
    prompt: string,
    note: NoteInputs,
    generation: Generation,
): Promise<AIResponse> {
    const { options, deps, result } = ctx;
    logger.info('Processing video', 'AIService', {
        videoId: note.videoId,
        format: ctx.format,
        provider: options.providerName ?? 'Auto',
        model: options.model ?? 'Default',
        maxTokens: generation.maxTokens,
        temperature: generation.temperature,
    });

    ctx.progress('ai', 'Contacting AI providers…');
    let outcome: ChainOutcome;
    try {
        outcome = await runProviderChain({
            aiService,
            prompt,
            providerName: options.providerName,
            model: options.model,
            enableFallback: options.enableAutoFallback ?? deps.settings.enableAutoFallback ?? true,
            maxTokens: generation.maxTokens,
            temperature: generation.temperature,
            attachVideo: note.attachVideo,
            signal: ctx.signal,
            progress: ctx.progress,
            assertLive: ctx.assertLive,
        });
    } catch (error) {
        if (error instanceof AllProvidersFailed) {
            result.failedProviders = error.failedProviders;
            result.error = error.message;
            ctx.userNotified = true;
        }
        throw error;
    }

    recordAnswer(ctx, outcome, generation.maxTokens);
    return outcome.response;
}

/** Record the saved note in processing history; a failure is logged, never fatal. */
async function recordHistory(ctx: RunContext, note: NoteInputs, response: AIResponse, filePath: string): Promise<void> {
    const { historyService } = ctx.deps;
    if (!historyService) return;
    try {
        await historyService.add({
            videoId: note.videoId,
            title: note.videoData.title,
            url: ctx.url,
            format: ctx.format,
            provider: response.provider,
            model: response.model,
            filePath,
            channelName: note.videoData.channelName,
            duration: note.videoData.duration,
        });
    } catch (error) {
        logger.warn('Note saved, but recording it in processing history failed', 'Plugin', {
            error: errorMessage(error),
        });
    }
}

/** Assemble, save and book-keep the note. Once the file is written the run is a success. */
async function saveNote(
    ctx: RunContext,
    services: ServiceContainer,
    note: NoteInputs,
    response: AIResponse,
): Promise<void> {
    ctx.progress('ai', 'Formatting note…');
    const formattedContent = services.promptService.processAIResponse(
        response.content,
        response.provider,
        response.model,
        ctx.format,
        {
            videoData: note.videoData,
            videoUrl: ctx.url,
            segments: note.segments,
            transcriptSource: note.transcript.source,
        },
    );

    ctx.progress('save', 'Saving note…');
    ctx.assertLive();
    const filePath = await services.fileService.saveToFile(
        note.videoData.title,
        formattedContent,
        ctx.deps.settings.outputPath,
    );

    // The note now exists in the vault, so the run has succeeded. Commit that before
    // any bookkeeping: a late cancel or a failed history write must not turn a written
    // note into a "cancelled"/failed result that drops its path.
    ctx.result.success = true;
    ctx.result.filePath = filePath;

    await recordHistory(ctx, note, response, filePath);
    new Notice(MESSAGES.SUCCESS(note.videoData.title));
}

/** The happy path, stage by stage. Throws on failure; a transcript refusal returns with `result.error` set. */
async function executeRun(ctx: RunContext): Promise<void> {
    ctx.assertLive();
    new Notice(MESSAGES.PROCESSING);

    const services = requireServices(ctx.deps);
    const videoId = services.videoService.extractVideoId(ctx.url);
    if (!videoId) throw new Error(MESSAGES.ERRORS.VIDEO_ID_EXTRACTION);
    noteDuplicate(ctx, videoId);

    ctx.progress('metadata', 'Fetching video metadata…');
    const videoData = await services.videoService.getVideoData(videoId, ctx.signal);
    ctx.assertLive();

    const transcript = await obtainTranscript(ctx, services.videoService, videoId, videoData);
    if (!transcript.ok) return;

    const note: NoteInputs = {
        videoId,
        videoData,
        transcript,
        segments: ctx.deps.settings.includeTimestamps !== false ? transcript.segments : undefined,
        attachVideo: transcript.source !== 'gemini',
    };
    const prompt = buildPrompt(ctx, services.promptService, note);
    const generation = generationFor(ctx, transcript);
    const response = await generateNote(ctx, services.aiService, prompt, note, generation);
    await saveNote(ctx, services, note, response);
}

/** The terminal result of a run that threw. */
function failureResult(ctx: RunContext, error: unknown): ProcessingResult {
    // Defensive: nothing after the save should throw, but if it does the note still exists.
    if (ctx.result.success) return ctx.result;
    if (error instanceof ProcessingCancelled || ctx.signal.aborted) {
        logger.info('Video processing cancelled', 'Plugin', { url: ctx.url });
        return { ...ctx.result, error: 'Processing cancelled' };
    }

    const message = errorMessage(error);
    logger.error('Video processing failed', 'Plugin', { error: message });
    if (!ctx.userNotified) {
        new Notice(`❌ ${message}`);
    }
    return { ...ctx.result, error: message };
}

/**
 * Turn a YouTube URL into a note in the vault.
 *
 * Never throws: every outcome — success, failure and cancellation — comes
 * back as a {@link ProcessingResult} so the caller can render it.
 */
export async function processVideo(
    deps: PipelineDeps,
    url: string,
    options: ProcessRunOptions = {},
): Promise<ProcessingResult> {
    if (deps.isUnloading) {
        logger.warn('Plugin is unloading — ignoring video processing request', 'Plugin');
        return { success: false, error: 'Plugin is shutting down' };
    }

    // One controller per run. An external signal (modal close) aborts it;
    // with no external signal, onunload owns the abort instead.
    const controller = new AbortController();
    const externalSignal = options.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal?.aborted) controller.abort();
    else externalSignal?.addEventListener('abort', onExternalAbort);
    // Registered unconditionally: an external signal usually owns the abort,
    // but onunload must be able to abort ANY in-flight run even if its owner never fires.
    deps.activeRunControllers.add(controller);

    const warnings: string[] = [];
    const ctx: RunContext = {
        deps,
        // Canonicalize once at the entry: intake patterns are unanchored, so
        // everything downstream (frontmatter source, prompt, timestamp links)
        // must only ever see the canonical watch URL.
        url: ValidationUtils.canonicalWatchUrl(url) ?? url,
        format: options.format ?? 'executive-summary',
        options,
        signal: controller.signal,
        progress: safeProgress(options.onProgress),
        warnings,
        result: { success: false, warnings },
        userNotified: false,
        assertLive: () => {
            if (controller.signal.aborted) throw new ProcessingCancelled();
        },
    };

    try {
        await executeRun(ctx);
        return ctx.result;
    } catch (error) {
        return failureResult(ctx, error);
    } finally {
        externalSignal?.removeEventListener('abort', onExternalAbort);
        deps.activeRunControllers.delete(controller);
    }
}
