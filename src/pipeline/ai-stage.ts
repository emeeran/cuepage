import { handleError } from '../services/error-handler';
import { errorMessage, logger } from '../services/logger';
import type { AIService } from '../services/ai-service';
import { checkNoteStructure } from '../templates/format-check';
import type { AIResponse, OutputFormat, YouTubePluginSettings } from '../types';
import { ProcessingCancelled, type ProgressFn } from './run-context';
import { missingSectionsWarning, outputTruncatedWarning } from './warnings';

/**
 * Per-provider failure reasons are shortened before they are joined into the
 * aggregate "All AI providers failed" message. Generous enough to keep e.g.
 * Ollama's full `ollama pull <model>` command intact, small enough that six
 * reasons stay readable in a Notice.
 */
const MAX_PROVIDER_REASON_CHARS = 240;
/** Hard ceiling for the joined aggregate message. */
const MAX_AGGREGATE_ERROR_CHARS = 1500;

/** Inputs of the provider chain, resolved once by the pipeline. */
export interface ChainRequest {
    aiService: AIService;
    prompt: string;
    /** Explicit provider choice, or undefined for auto mode. */
    providerName?: string;
    /** User model override (provider-specific; see {@link modelOverrideFor}). */
    model?: string;
    enableFallback: boolean;
    maxTokens: number;
    temperature: number;
    attachVideo: boolean;
    signal: AbortSignal;
    progress: ProgressFn;
    assertLive: () => void;
}

/** What the chain produced: the kept reply plus every provider that lost. */
export interface ChainOutcome {
    response: AIResponse;
    failedProviders: string[];
    outputTruncated: boolean;
}

/** The chain ran dry; carries the aggregate, already shown to the user. */
export class AllProvidersFailed extends Error {
    constructor(
        message: string,
        readonly failedProviders: string[],
    ) {
        super(message);
        this.name = 'AllProvidersFailed';
    }
}

/**
 * Providers to try, in try order. Each `processWith` call runs with
 * fallback disabled so the failures stay attributable here instead of being
 * swallowed inside the AI service.
 */
export function buildProviderChain(
    providerName: string | undefined,
    aiService: AIService,
    enableFallback: boolean,
): string[] {
    const names = aiService.getProviderNames();
    if (!enableFallback) return providerName ? [providerName] : names.slice(0, 1);
    if (!providerName) return names;
    return [providerName, ...names.filter(name => name !== providerName)];
}

/**
 * A model override is provider-specific: the user's Gemini model name must NOT
 * be sent to Ollama/OpenRouter/etc. when the chain falls back — each fallback
 * provider uses its own default model.
 */
function modelOverrideFor(provider: string, primary: string | undefined, request: ChainRequest): string | undefined {
    const { model, providerName, aiService } = request;
    if (!model) return undefined;
    // Explicit selection: the override rides with the chosen provider.
    if (providerName) return provider === primary ? model : undefined;
    // Auto mode: only hand the model to a provider that actually
    // offers it (per its known model list) — otherwise a Gemini
    // model name would land on Groq and fail spuriously.
    const known = aiService.getProviderModels(provider);
    return Array.isArray(known) && known.includes(model) ? model : undefined;
}

/**
 * Surface WHY each provider failed, not just the last one's message — the tail
 * of the chain is usually the least informative (e.g. local Ollama missing a model).
 */
function aggregateFailure(failedReasons: Map<string, string>, lastError: unknown): string {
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
    logger.error('AI Processing failed', 'Plugin', { error: error.message, summary });
    return truncated;
}

/**
 * Drive the fallback chain here rather than inside the AI service so each
 * provider's failure can be attributed in the result. Throws
 * {@link AllProvidersFailed} (after showing the aggregate) when none answered.
 */
export async function runProviderChain(request: ChainRequest): Promise<ChainOutcome> {
    const { aiService, prompt, signal, progress, assertLive } = request;
    const chain = buildProviderChain(request.providerName, aiService, request.enableFallback);
    const failedProviders: string[] = [];
    const failedReasons = new Map<string, string>();
    let lastError: unknown;
    const [primaryProvider] = chain;

    for (const name of chain) {
        assertLive();
        progress('ai', `Trying ${name}…`);
        // Set by the provider whose reply is kept; fresh for every attempt.
        const attempt = { outputTruncated: false };
        try {
            const response = await aiService.processWith(
                name,
                prompt,
                modelOverrideFor(name, primaryProvider, request),
                {
                    signal,
                    maxTokens: request.maxTokens,
                    temperature: request.temperature,
                    attachVideo: request.attachVideo,
                    onOutputTruncated: () => {
                        attempt.outputTruncated = true;
                    },
                },
                false,
            );
            return { response, failedProviders, outputTruncated: attempt.outputTruncated };
        } catch (error) {
            if (signal.aborted) throw new ProcessingCancelled();
            failedProviders.push(name);
            const message = errorMessage(error).slice(0, MAX_PROVIDER_REASON_CHARS);
            failedReasons.set(name, message);
            lastError = error;
            logger.warn('Provider failed — trying the next one', 'Plugin', { provider: name, error: message });
        }
    }

    const message = aggregateFailure(failedReasons, lastError);
    // The aggregate already carries per-provider attribution — never run it
    // through quota classification, which substring-matches the joined
    // reasons and replaces the real causes with one provider's notice.
    const enriched = new AllProvidersFailed(message, failedProviders);
    handleError(enriched, 'AI Processing');
    throw enriched;
}

/**
 * Warn when the reply came back incomplete: cut off at the output-token
 * limit (reported by the provider), or missing sections its format's
 * skeleton asks for. The note is still saved — a partial note beats none.
 * A custom prompt defines its own structure, so only the cut-off is checked.
 */
export function checkReplyShape(
    settings: YouTubePluginSettings,
    reply: { content: string; format: OutputFormat; outputTruncated: boolean; maxTokens: number },
    warnings: string[],
): void {
    const { content, format, outputTruncated, maxTokens } = reply;
    if (outputTruncated) {
        warnings.push(outputTruncatedWarning(maxTokens));
        logger.warn('AI reply hit the output-token limit', 'Plugin', { format, maxTokens });
        return;
    }
    if (settings.customPrompts?.[format]?.trim()) return;
    const { missingSections } = checkNoteStructure(content, format);
    if (missingSections.length) {
        warnings.push(missingSectionsWarning(missingSections));
        logger.info('AI reply is missing expected sections', 'Plugin', { format, missingSections });
    }
}
