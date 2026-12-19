/**
 * Unit tests for the `processYouTubeVideo` pipeline in `src/main.ts`.
 *
 * The plugin class is constructed with the mocked Obsidian `Plugin` base and
 * its private `settings` / `serviceContainer` / `historyService` slots are
 * injected directly, so each test drives only the pipeline (not `onload`).
 *
 * `onload` is deliberately not exercised: it constructs the real
 * ServiceContainer, which wires network-backed providers and vault writes —
 * that belongs to an integration test, not a unit one.
 */

import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import type { PluginManifest } from 'obsidian';
import YoutubeClipperPlugin from '../../src/main';
import { getNoticeCalls, resetNoticeCalls } from '../__mocks__/obsidian';
import { ProcessingHistoryService } from '../../src/services/processing-history';
import type {
    AIResponse,
    OutputFormat,
    ProcessingResult,
    PromptService,
    ServiceContainer,
    TranscriptOutcome,
    VideoData,
    VideoDataService,
    YouTubePluginSettings,
} from '../../src/types';

const VIDEO_ID = 'dQw4w9WgXcQ';
const VIDEO_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;

/** Shape `PromptService.createAnalysisPrompt` reports real trimming through. */
interface TruncationInfo {
    budget: number;
    originalLength: number;
}

const VIDEO_DATA: VideoData = {
    title: 'Test Video Title',
    description: 'A test video',
    duration: 600,
    channelName: 'Test Channel',
    publishedAt: '2024-01-01T00:00:00Z',
    thumbnail: 'https://example.com/thumb.jpg',
};

/**
 * A reply with every section the default format (executive-summary) expects,
 * so a clean run produces no "missing sections" warning.
 */
const EXECUTIVE_SUMMARY_NOTE = [
    '## Executive Summary',
    '## Strategic Insights',
    '## Impact Assessment',
    '## Key References',
    '## Action Items',
].join('\n\n');

const SUCCESS_RESPONSE: AIResponse = {
    content: EXECUTIVE_SUMMARY_NOTE,
    provider: 'Google Gemini',
    model: 'gemini-2.0-flash',
};

const OK_TRANSCRIPT: TranscriptOutcome = {
    ok: true,
    transcript: {
        fullText: 'hello world, this is the transcript',
        segments: [{ start: 0, duration: 2, text: 'hello world' }],
        language: 'en',
        truncated: false,
    },
};

function makeSettings(over: Partial<YouTubePluginSettings> = {}): YouTubePluginSettings {
    return {
        geminiApiKey: `AIza${'A'.repeat(35)}`,
        groqApiKey: '',
        ollamaApiKey: '',
        ollamaEndpoint: 'http://localhost:11434',
        huggingFaceApiKey: '',
        openRouterApiKey: '',
        outputPath: 'YouTube/Notes',
        useEnvironmentVariables: false,
        environmentPrefix: 'YTC',
        performanceMode: 'balanced',
        enableAutoFallback: true,
        transcriptLanguage: '',
        includeTimestamps: true,
        warnOnDuplicates: true,
        persistTranscriptCache: false,
        requireTranscript: true,
        transcribeWithoutCaptions: true,
        customPrompts: {},
        defaultMaxTokens: 4096,
        defaultTemperature: 0.5,
        ...over,
    };
}

function makeManifest(over: Partial<PluginManifest> = {}): PluginManifest {
    return {
        id: 'youtube-to-note',
        name: 'YouTube to Note',
        author: 'Test Author',
        version: '2.0.0',
        minAppVersion: '1.4.0',
        description: 'Turn a YouTube video into a note',
        isDesktopOnly: false,
        dir: '.obsidian/plugins/youtube-to-note',
        ...over,
    };
}

/** Every collaborator the stubbed container exposes, as a typed jest.fn. */
interface ContainerMocks {
    extractVideoId: jest.Mock;
    getVideoData: jest.Mock;
    fetchTranscriptOutcome: jest.Mock;
    getProviderNames: jest.Mock;
    getProviderModels: jest.Mock;
    setModelParameters: jest.Mock;
    processWith: jest.Mock;
    createAnalysisPrompt: jest.Mock;
    processAIResponse: jest.Mock;
    saveToFile: jest.Mock;
}

/** Build a fully-stubbed container: every collaborator is a jest.fn. */
function makeContainer(
    overrides: {
        transcriptOutcome?: TranscriptOutcome;
        processWith?: jest.Mock;
        videoData?: VideoData;
        getProviderModels?: jest.Mock;
        getProviderNames?: jest.Mock;
        /** A stand-in for the Gemini transcription service; absent = none configured. */
        transcriptionService?: { isAvailable: jest.Mock; transcribe: jest.Mock };
    } = {},
): { container: ServiceContainer; mocks: ContainerMocks } {
    const processWith = overrides.processWith ?? jest.fn(async () => SUCCESS_RESPONSE);

    const mocks: ContainerMocks = {
        extractVideoId: jest.fn(() => VIDEO_ID),
        getVideoData: jest.fn(async () => overrides.videoData ?? VIDEO_DATA),
        fetchTranscriptOutcome: jest.fn(async () => overrides.transcriptOutcome ?? OK_TRANSCRIPT),
        getProviderNames: (overrides.getProviderNames ?? jest.fn(() => ['Google Gemini', 'Groq'])) as jest.Mock,
        getProviderModels:
            overrides.getProviderModels ??
            jest.fn(
                (provider: string) =>
                    (
                        ({
                            'Google Gemini': ['gemini-2.5-flash-lite', 'gemini-2.5-pro'],
                            Groq: ['llama-3.3-70b-versatile'],
                        }) as Record<string, string[]>
                    )[provider],
            ),
        setModelParameters: jest.fn(),
        processWith,
        createAnalysisPrompt: jest.fn(() => 'ANALYSIS PROMPT'),
        processAIResponse: jest.fn(() => 'FORMATTED NOTE'),
        saveToFile: jest.fn(async () => 'YouTube/Notes/Test Video Title.md'),
    };

    const container = {
        aiService: {
            getProviderNames: mocks.getProviderNames,
            getProviderModels: mocks.getProviderModels,
            setModelParameters: mocks.setModelParameters,
            processWith: mocks.processWith,
        },
        videoService: {
            extractVideoId: mocks.extractVideoId,
            getVideoData: mocks.getVideoData,
            fetchTranscriptOutcome: mocks.fetchTranscriptOutcome,
        } as unknown as VideoDataService,
        fileService: {
            saveToFile: mocks.saveToFile,
            openFileWithConfirmation: jest.fn(),
        },
        cacheService: { get: jest.fn(), set: jest.fn(), delete: jest.fn(), clear: jest.fn() },
        promptService: {
            createAnalysisPrompt: mocks.createAnalysisPrompt,
            processAIResponse: mocks.processAIResponse,
        } as unknown as PromptService,
        transcriptionService: overrides.transcriptionService,
    } as unknown as ServiceContainer;

    return { container, mocks };
}

/** Plugin with private slots injected — `onload` is never called. */
function makePlugin(
    settings: YouTubePluginSettings,
    container: ServiceContainer,
    history?: Partial<ProcessingHistoryService>,
): YoutubeClipperPlugin {
    const plugin = new YoutubeClipperPlugin({} as never, makeManifest());
    Object.assign(plugin, { settings: settings, serviceContainer: container, historyService: history });
    return plugin;
}

interface ProgressSpy {
    stages: string[];
    updates: Array<{ stage: string; detail?: string }>;
}

function makeProgressSpy(): ProgressSpy & { onProgress: (u: { stage: string; detail?: string }) => void } {
    const updates: Array<{ stage: string; detail?: string }> = [];
    return {
        updates,
        get stages(): string[] {
            const seen: string[] = [];
            for (const update of updates) {
                if (!seen.includes(update.stage)) seen.push(update.stage);
            }
            return seen;
        },
        onProgress: update => {
            updates.push(update);
        },
    };
}

describe('processYouTubeVideo pipeline', () => {
    beforeEach(() => {
        resetNoticeCalls();
    });

    describe('success path', () => {
        it('returns a populated ProcessingResult and saves the note', async () => {
            const { container, mocks } = makeContainer();
            const plugin = makePlugin(makeSettings(), container);

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            expect(result.success).toBe(true);
            expect(result.error).toBeUndefined();
            expect(result.filePath).toBe('YouTube/Notes/Test Video Title.md');
            expect(result.providerUsed).toBe('Google Gemini');
            expect(result.modelUsed).toBe('gemini-2.0-flash');
            expect(result.warnings).toEqual([]);

            expect(mocks.extractVideoId).toHaveBeenCalledWith(VIDEO_URL);
            expect(mocks.getVideoData).toHaveBeenCalledWith(VIDEO_ID, expect.anything());
            expect(mocks.fetchTranscriptOutcome).toHaveBeenCalledWith(VIDEO_ID, '', expect.anything());
            expect(mocks.saveToFile).toHaveBeenCalledWith('Test Video Title', 'FORMATTED NOTE', 'YouTube/Notes');
            expect(mocks.processAIResponse).toHaveBeenCalledWith(
                SUCCESS_RESPONSE.content,
                SUCCESS_RESPONSE.provider,
                SUCCESS_RESPONSE.model,
                'executive-summary',
                {
                    videoData: VIDEO_DATA,
                    videoUrl: VIDEO_URL,
                    segments: OK_TRANSCRIPT.ok ? OK_TRANSCRIPT.transcript.segments : undefined,
                    transcriptSource: 'captions',
                },
            );
            expect(result.transcriptSource).toBe('captions');
            // Captions say nothing about what is shown, so the video still goes along.
            expect(mocks.createAnalysisPrompt).toHaveBeenCalledWith(expect.objectContaining({ videoAttached: true }));
            expect(mocks.processWith.mock.calls[0]?.[3]).toMatchObject({ attachVideo: true });
        });

        it('records auto-generated captions as such', async () => {
            const { container, mocks } = makeContainer({
                transcriptOutcome: {
                    ok: true,
                    transcript: { fullText: 'auto words', segments: [], isAutoGenerated: true },
                },
            });
            const result = await makePlugin(makeSettings(), container).processYouTubeVideo(VIDEO_URL);

            expect(result.transcriptSource).toBe('auto-captions');
            expect(mocks.processAIResponse.mock.calls[0]?.[4]).toMatchObject({ transcriptSource: 'auto-captions' });
        });

        it('reports progress through every stage, in execution order', async () => {
            const { container } = makeContainer();
            const plugin = makePlugin(makeSettings(), container);
            const spy = makeProgressSpy();

            await plugin.processYouTubeVideo(VIDEO_URL, { onProgress: spy.onProgress });

            expect(spy.stages).toEqual(['metadata', 'transcript', 'prompt', 'ai', 'save']);
            expect(spy.updates[spy.updates.length - 1]?.detail).toBe('Saving note…');
            // Providers are announced individually inside the 'ai' stage.
            expect(spy.updates.some(update => update.detail === 'Trying Google Gemini…')).toBe(true);
        });

        it('notifies on start and completion only', async () => {
            const { container } = makeContainer();
            const plugin = makePlugin(makeSettings(), container);

            await plugin.processYouTubeVideo(VIDEO_URL);

            expect(getNoticeCalls()).toHaveLength(2);
            expect(getNoticeCalls()[0]?.message).toBe('Processing YouTube video...');
            expect(getNoticeCalls()[1]?.message).toBe('Successfully processed: Test Video Title');
        });

        it('threads the per-run format, model, provider and user instructions through', async () => {
            const { container, mocks } = makeContainer();
            const plugin = makePlugin(makeSettings(), container);

            await plugin.processYouTubeVideo(VIDEO_URL, {
                format: 'article' as OutputFormat,
                model: 'gemini-1.5-flash',
                providerName: 'Groq',
                userInstructions: 'Keep it under 200 words',
            });

            expect(mocks.createAnalysisPrompt).toHaveBeenCalledWith(
                expect.objectContaining({
                    format: 'article',
                    providerName: 'Groq',
                    userInstructions: 'Keep it under 200 words',
                    videoUrl: VIDEO_URL,
                }),
            );
            expect(mocks.processWith).toHaveBeenCalledWith(
                'Groq',
                'ANALYSIS PROMPT',
                'gemini-1.5-flash',
                // The article skeleton needs more than the 4096-token setting: raised to its floor.
                expect.objectContaining({ signal: expect.anything(), maxTokens: 8192, temperature: 0.5 }),
                false,
            );
            // A pinned provider is tried first; the chain stops at the first success.
            expect(mocks.processWith).toHaveBeenCalledTimes(1);
            expect(mocks.processAIResponse.mock.calls[0]?.[3]).toBe('article');
        });

        it('omits transcript segments when timestamps are disabled', async () => {
            const { container, mocks } = makeContainer();
            const plugin = makePlugin(makeSettings({ includeTimestamps: false }), container);

            await plugin.processYouTubeVideo(VIDEO_URL);

            expect(mocks.createAnalysisPrompt).toHaveBeenCalledWith(expect.objectContaining({ segments: undefined }));
        });

        it('flags a source-capped transcript as both a flag and a warning', async () => {
            const truncated: TranscriptOutcome = {
                ok: true,
                transcript: { fullText: 'partial', segments: [], truncated: true },
            };
            const { container } = makeContainer({ transcriptOutcome: truncated });
            const plugin = makePlugin(makeSettings(), container);

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            expect(result.success).toBe(true);
            expect(result.transcriptTruncated).toBe(true);
            expect(result.warnings?.join(' ')).toContain('capped at the source ceiling of 150,000');
        });

        it('surfaces the real budget numbers when PromptService trims the transcript', async () => {
            const { container, mocks } = makeContainer();
            mocks.createAnalysisPrompt.mockImplementation(options => {
                const info = options as { onTruncated?: (info: TruncationInfo) => void };
                info.onTruncated?.({ budget: 20_000, originalLength: 95_000 });
                return 'ANALYSIS PROMPT';
            });
            const plugin = makePlugin(makeSettings(), container);

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            expect(result.success).toBe(true);
            expect(result.transcriptTruncated).toBe(true);
            expect(result.warnings?.join(' ')).toContain(
                'Transcript trimmed to the first 20,000 of 95,000 characters for this format.',
            );
        });

        it('reports both truncation sources in the same run as two distinct warnings', async () => {
            const truncated: TranscriptOutcome = {
                ok: true,
                transcript: { fullText: 'partial', segments: [], truncated: true },
            };
            const { container, mocks } = makeContainer({ transcriptOutcome: truncated });
            mocks.createAnalysisPrompt.mockImplementation(options => {
                const info = options as { onTruncated?: (info: TruncationInfo) => void };
                info.onTruncated?.({ budget: 20_000, originalLength: 95_000 });
                return 'ANALYSIS PROMPT';
            });
            const plugin = makePlugin(makeSettings(), container);

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            expect(result.success).toBe(true);
            // One flag, two reasons: the source ceiling and the per-format budget.
            expect(result.transcriptTruncated).toBe(true);
            expect(result.warnings).toHaveLength(2);
            expect(result.warnings?.join(' ')).toContain('capped at the source ceiling of 150,000');
            expect(result.warnings?.join(' ')).toContain(
                'Transcript trimmed to the first 20,000 of 95,000 characters for this format.',
            );
        });

        it('keeps going when a progress callback throws', async () => {
            const { container, mocks } = makeContainer();
            const plugin = makePlugin(makeSettings(), container);
            const spy = makeProgressSpy();
            spy.onProgress = () => {
                throw new Error('renderer blew up');
            };

            const result = await plugin.processYouTubeVideo(VIDEO_URL, { onProgress: spy.onProgress });

            expect(result.success).toBe(true);
            expect(result.filePath).toBe('YouTube/Notes/Test Video Title.md');
            expect(mocks.saveToFile).toHaveBeenCalledTimes(1);
        });

        it('threads the settings-level prompt overrides through to the prompt service', async () => {
            const { container, mocks } = makeContainer();
            const plugin = makePlugin(
                makeSettings({ customPrompts: { 'quick-notes': 'Answer in five bullets.' } }),
                container,
            );

            await plugin.processYouTubeVideo(VIDEO_URL, { format: 'quick-notes' as OutputFormat });

            expect(mocks.createAnalysisPrompt).toHaveBeenCalledWith(
                expect.objectContaining({
                    format: 'quick-notes',
                    customPrompts: { 'quick-notes': 'Answer in five bullets.' },
                }),
            );
        });

        it('records the run in processing history', async () => {
            const { container } = makeContainer();
            const history = {
                find: jest.fn(() => undefined),
                add: jest.fn(async () => undefined),
            };
            const plugin = makePlugin(makeSettings(), container, history as unknown as ProcessingHistoryService);

            await plugin.processYouTubeVideo(VIDEO_URL);

            expect(history.find).toHaveBeenCalledWith(VIDEO_ID);
            expect(history.add).toHaveBeenCalledWith(
                expect.objectContaining({
                    videoId: VIDEO_ID,
                    url: VIDEO_URL,
                    title: 'Test Video Title',
                    provider: 'Google Gemini',
                    model: 'gemini-2.0-flash',
                    filePath: 'YouTube/Notes/Test Video Title.md',
                }),
            );
        });
    });

    describe('reply shape', () => {
        type RequestOptions = { maxTokens?: number; temperature?: number; onOutputTruncated?: () => void };
        const lastRequest = (mocks: ContainerMocks): RequestOptions =>
            mocks.processWith.mock.calls.at(-1)?.[3] as RequestOptions;

        it('warns when the provider reports the reply hit the output-token limit', async () => {
            const processWith = jest.fn(async (...args: unknown[]) => {
                (args[3] as RequestOptions).onOutputTruncated?.();
                return SUCCESS_RESPONSE;
            });
            const { container } = makeContainer({ processWith: processWith as unknown as jest.Mock });
            const plugin = makePlugin(makeSettings(), container);

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            expect(result.success).toBe(true);
            expect(result.warnings).toEqual([
                expect.stringContaining('stopped at its 4,096-token output limit, so the end of the note is missing'),
            ]);
        });

        it('only counts a cut-off from the provider whose reply was kept', async () => {
            const processWith = jest
                .fn(async (...args: unknown[]) => {
                    (args[3] as RequestOptions).onOutputTruncated?.();
                    throw new Error('Google Gemini: server error');
                })
                .mockImplementationOnce(async (...args: unknown[]) => {
                    (args[3] as RequestOptions).onOutputTruncated?.();
                    throw new Error('Google Gemini: server error');
                })
                .mockImplementationOnce(async () => ({ ...SUCCESS_RESPONSE, provider: 'Groq' }));
            const { container } = makeContainer({ processWith: processWith as unknown as jest.Mock });
            const plugin = makePlugin(makeSettings(), container);

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            expect(result.warnings?.join(' ')).not.toContain('output limit');
        });

        it('warns about sections the format expects but the reply lacks', async () => {
            const processWith = jest.fn(async () => ({
                ...SUCCESS_RESPONSE,
                content: '## Executive Summary\n\n## Strategic Insights',
            }));
            const { container } = makeContainer({ processWith: processWith as unknown as jest.Mock });
            const plugin = makePlugin(makeSettings(), container);

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            expect(result.success).toBe(true);
            expect(result.warnings).toEqual([
                'The note is missing sections this format usually has: Impact Assessment, Key References, Action Items.',
            ]);
        });

        it('skips the section check when the format has a custom prompt', async () => {
            const processWith = jest.fn(async () => ({ ...SUCCESS_RESPONSE, content: 'Five bullets.' }));
            const { container } = makeContainer({ processWith: processWith as unknown as jest.Mock });
            const plugin = makePlugin(
                makeSettings({ customPrompts: { 'executive-summary': 'Summarise in five bullets.' } }),
                container,
            );

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            expect(result.warnings).toEqual([]);
        });

        it('raises the output budget for long formats and never lowers a larger setting', async () => {
            const { container, mocks } = makeContainer();
            const plugin = makePlugin(makeSettings({ defaultMaxTokens: 2048 }), container);

            await plugin.processYouTubeVideo(VIDEO_URL, { format: 'technical-analysis' as OutputFormat });
            expect(lastRequest(mocks).maxTokens).toBe(8192);

            await plugin.processYouTubeVideo(VIDEO_URL, { format: 'quick-notes' as OutputFormat, maxTokens: 12_000 });
            expect(lastRequest(mocks).maxTokens).toBe(12_000);
        });

        it('caps the temperature for the full transcript', async () => {
            const { container, mocks } = makeContainer();
            const plugin = makePlugin(makeSettings({ defaultTemperature: 0.8 }), container);

            await plugin.processYouTubeVideo(VIDEO_URL, { format: 'complete-transcription' as OutputFormat });

            expect(lastRequest(mocks).temperature).toBe(0.2);
        });
    });

    describe('provider fallback', () => {
        it('attributes the providers that failed and warns about the fallback', async () => {
            const processWith = jest
                .fn<() => Promise<AIResponse>>()
                .mockRejectedValueOnce(new Error('quota exhausted'))
                .mockResolvedValueOnce({ content: 'ok', provider: 'Groq', model: 'llama-3.3-70b-versatile' });
            const { container, mocks } = makeContainer({ processWith });
            const plugin = makePlugin(makeSettings(), container);

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            expect(result.success).toBe(true);
            expect(result.failedProviders).toEqual(['Google Gemini']);
            expect(result.providerUsed).toBe('Groq');
            expect(result.warnings?.join(' ')).toContain('Fell back to Groq after Google Gemini failed');
            expect(mocks.processAIResponse.mock.calls[0]?.[1]).toBe('Groq');
        });

        it('fails with every provider attributed when the whole chain fails', async () => {
            const processWith = jest
                .fn<() => Promise<AIResponse>>()
                .mockRejectedValueOnce(new Error('quota exhausted'))
                .mockRejectedValue(new Error('model not found: gemini-2.5-flash-lite'));
            const { container, mocks } = makeContainer({ processWith });
            const plugin = makePlugin(makeSettings(), container);

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            expect(result.success).toBe(false);
            // Every provider's reason is surfaced, not just the chain tail's.
            expect(result.error).toContain('All AI providers failed');
            expect(result.error).toContain('Google Gemini: quota exhausted');
            expect(result.error).toContain('Groq: model not found: gemini-2.5-flash-lite');
            expect(result.failedProviders).toEqual(['Google Gemini', 'Groq']);
            expect(result.providerUsed).toBeUndefined();
            expect(getNoticeCalls()).toHaveLength(2); // "processing" + the failure notice
            expect(getNoticeCalls()[1]?.message).toContain('All AI providers failed');
            expect(getNoticeCalls()[1]?.message).toContain('Google Gemini: quota exhausted');
            expect(mocks.saveToFile).not.toHaveBeenCalled();
        });

        it('keeps every provider reason readable when the whole chain fails', async () => {
            const chain = ['Google Gemini', 'Groq', 'OpenRouter', 'Ollama Cloud', 'Hugging Face', 'Ollama'];
            const longReason =
                "Ollama model not found: qwen3:14b. Please make sure the model is pulled in Ollama using 'ollama pull qwen3:14b'." +
                ' If it is already pulled, check that the Ollama endpoint in settings matches the running server.';
            const reasons: Record<string, string> = {
                'Google Gemini':
                    'Gemini API error: The input token count exceeds the maximum number of tokens allowed 1048576.',
                Groq: 'Groq API error: Model not found or you do not have access.',
                OpenRouter: 'OpenRouter: network error reaching openrouter.ai — check your internet connection.',
                'Ollama Cloud': 'Ollama Cloud could not be reached (ollama.com). Check your internet connection.',
                'Hugging Face': 'This model is not deployed on hf-inference. Pick another model in settings.',
                Ollama: longReason,
            };
            const processWith = jest.fn<(provider: string) => Promise<AIResponse>>(async provider => {
                throw new Error(reasons[provider] ?? 'failed');
            });
            const { container, mocks } = makeContainer({
                processWith,
                getProviderNames: jest.fn(() => chain),
            });
            const plugin = makePlugin(makeSettings(), container);

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            const message = result.error ?? '';
            expect(result.success).toBe(false);
            expect(result.failedProviders).toEqual(chain);
            // No reason is cut mid-word and the chain tail is not dropped…
            for (const [name, reason] of Object.entries(reasons)) {
                // Attributed exactly once: a reason that already leads with "Name:" is not prefixed again.
                expect(message).toContain(reason.startsWith(`${name}:`) ? reason : `${name}: ${reason}`);
                expect(message).not.toContain(`${name}: ${name}:`);
            }
            // …including a reason longer than the old 160-char per-provider cap.
            expect(message).toContain(longReason);
            expect(message.length).toBeLessThanOrEqual(1500);
            expect(getNoticeCalls()[1]?.message).toContain("using 'ollama pull qwen3:14b'");
            expect(mocks.saveToFile).not.toHaveBeenCalled();
        });

        it("shows each provider's own message verbatim — no re-wording, no doubled name, no dead Retry", async () => {
            const geminiMessage = 'Google Gemini: Rate limit reached. Retry in 7s. Try a shorter video or wait.';
            const groqMessage =
                'Groq: Invalid or expired API key. Check it in the plugin settings or at console.groq.com/keys.';
            const processWith = jest
                .fn<() => Promise<AIResponse>>()
                .mockRejectedValueOnce(new Error(geminiMessage))
                .mockRejectedValue(new Error(groqMessage));
            const { container } = makeContainer({ processWith });
            const plugin = makePlugin(makeSettings(), container);

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            expect(result.error).toBe(`All AI providers failed — ${geminiMessage} · ${groqMessage}`);
            expect(result.error).not.toContain('Groq: Groq');
            const failure = getNoticeCalls()[1];
            // Both reasons reach the notice — the rate limit no longer hides the bad key.
            expect(failure?.message).toContain('Retry in 7s');
            expect(failure?.message).toContain('console.groq.com/keys');
            // A normal, self-dismissing notice (the old quota notice was pinned open with a Retry that did nothing).
            expect(failure?.duration).toBeUndefined();
        });

        it('scopes a model override to providers that actually offer it (auto mode)', async () => {
            const processWith = jest
                .fn<() => Promise<AIResponse>>()
                .mockRejectedValueOnce(new Error('quota exhausted'))
                .mockResolvedValueOnce({ content: 'ok', provider: 'Groq', model: 'llama-3.3-70b-versatile' });
            const { container, mocks } = makeContainer({ processWith });
            const plugin = makePlugin(makeSettings(), container);

            const result = await plugin.processYouTubeVideo(VIDEO_URL, { model: 'gemini-2.5-flash-lite' });

            expect(result.success).toBe(true);
            const geminiModelArg = (mocks.processWith.mock.calls[0] as unknown[])[2] as string | undefined;
            const groqModelArg = (mocks.processWith.mock.calls[1] as unknown[])[2] as string | undefined;
            // The Gemini model rides with Gemini…
            expect(geminiModelArg).toBe('gemini-2.5-flash-lite');
            // …and never reaches Groq as a model name — Groq uses its default.
            expect(groqModelArg).toBeUndefined();
        });

        it('delivers a model override only to the provider that lists it when the chain falls back', async () => {
            // A Groq-only model name: Gemini must not receive it as its model.
            const processWith = jest
                .fn<() => Promise<AIResponse>>()
                .mockRejectedValueOnce(new Error('quota exhausted'))
                .mockResolvedValueOnce({ content: 'ok', provider: 'Groq', model: 'llama-3.3-70b-versatile' });
            const { container, mocks } = makeContainer({ processWith });
            const plugin = makePlugin(makeSettings(), container);

            const result = await plugin.processYouTubeVideo(VIDEO_URL, { model: 'llama-3.3-70b-versatile' });

            expect(result.success).toBe(true);
            const geminiModelArg = (mocks.processWith.mock.calls[0] as unknown[])[2] as string | undefined;
            const groqModelArg = (mocks.processWith.mock.calls[1] as unknown[])[2] as string | undefined;
            expect(geminiModelArg).toBeUndefined();
            expect(groqModelArg).toBe('llama-3.3-70b-versatile');
        });

        it('honors an explicit provider selection: chain starts there and the override rides with it', async () => {
            const processWith = jest.fn<() => Promise<AIResponse>>().mockResolvedValue({
                content: 'ok',
                provider: 'Groq',
                model: 'gemini-2.5-flash-lite',
            });
            const { container, mocks } = makeContainer({ processWith });
            const plugin = makePlugin(makeSettings(), container);

            const result = await plugin.processYouTubeVideo(VIDEO_URL, {
                providerName: 'Groq',
                model: 'llama-3.3-70b-versatile',
            });

            expect(result.success).toBe(true);
            // Explicit selection: Groq first, override attached.
            expect(mocks.processWith.mock.calls[0]![0]).toBe('Groq');
            expect((mocks.processWith.mock.calls[0] as unknown[])[2]).toBe('llama-3.3-70b-versatile');
        });

        it('tries only the pinned provider when auto-fallback is off', async () => {
            const processWith = jest.fn<() => Promise<AIResponse>>().mockRejectedValue(new Error('down'));
            const { container, mocks } = makeContainer({ processWith });
            const plugin = makePlugin(makeSettings(), container);

            await plugin.processYouTubeVideo(VIDEO_URL, { providerName: 'Groq', enableAutoFallback: false });

            expect(mocks.processWith).toHaveBeenCalledTimes(1);
            expect(mocks.processWith.mock.calls[0]?.[0]).toBe('Groq');
        });

        it('sends per-run generation parameters with the request, not on the shared providers', async () => {
            const { container, mocks } = makeContainer();
            const plugin = makePlugin(makeSettings(), container);

            await plugin.processYouTubeVideo(VIDEO_URL, { maxTokens: 1024, temperature: 0.2 });

            expect(mocks.setModelParameters).not.toHaveBeenCalled();
            expect(mocks.processWith).toHaveBeenCalledWith(
                'Google Gemini',
                'ANALYSIS PROMPT',
                undefined,
                expect.objectContaining({ maxTokens: 1024, temperature: 0.2, signal: expect.anything() }),
                false,
            );
        });

        it('falls back to the settings defaults when a run sets no generation parameters', async () => {
            const { container, mocks } = makeContainer();
            const plugin = makePlugin(makeSettings({ defaultMaxTokens: 8192, defaultTemperature: 0.3 }), container);

            await plugin.processYouTubeVideo(VIDEO_URL);

            expect(mocks.processWith).toHaveBeenCalledWith(
                'Google Gemini',
                'ANALYSIS PROMPT',
                undefined,
                expect.objectContaining({ maxTokens: 8192, temperature: 0.3 }),
                false,
            );
        });
    });

    describe('cancellation', () => {
        it('returns a clean cancelled result and fires no Notice when pre-aborted', async () => {
            const { container, mocks } = makeContainer();
            const plugin = makePlugin(makeSettings(), container);
            const controller = new AbortController();
            controller.abort();

            const result = await plugin.processYouTubeVideo(VIDEO_URL, { signal: controller.signal });

            expect(result).toEqual({ success: false, error: 'Processing cancelled', warnings: [] });
            expect(getNoticeCalls()).toHaveLength(0);
            expect(mocks.getVideoData).not.toHaveBeenCalled();
            expect(mocks.processWith).not.toHaveBeenCalled();
        });

        it('propagates an abort raised mid-run into the cancelled result', async () => {
            const controller = new AbortController();
            const processWith = jest.fn<() => Promise<AIResponse>>().mockImplementation(() => {
                controller.abort();
                return Promise.reject(new Error('The user aborted a request.'));
            });
            const { container, mocks } = makeContainer({ processWith });
            const plugin = makePlugin(makeSettings(), container);

            const result = await plugin.processYouTubeVideo(VIDEO_URL, { signal: controller.signal });

            expect(result.success).toBe(false);
            expect(result.error).toBe('Processing cancelled');
            expect(result.filePath).toBeUndefined();
            expect(mocks.saveToFile).not.toHaveBeenCalled();
        });

        it('reports success with the file path when the cancel lands after the note is written', async () => {
            const controller = new AbortController();
            const { container, mocks } = makeContainer();
            mocks.saveToFile.mockImplementation(async () => {
                controller.abort(); // user hits Cancel while the vault write completes
                return 'YouTube/Notes/Test Video Title.md';
            });
            const history = {
                find: jest.fn(() => undefined),
                add: jest.fn(async () => {
                    throw new Error('history write failed');
                }),
            };
            const plugin = makePlugin(makeSettings(), container, history as unknown as ProcessingHistoryService);

            const result = await plugin.processYouTubeVideo(VIDEO_URL, { signal: controller.signal });

            expect(result.success).toBe(true);
            expect(result.error).toBeUndefined();
            expect(result.filePath).toBe('YouTube/Notes/Test Video Title.md');
        });

        it('keeps a written note a success when only the history write fails', async () => {
            const { container } = makeContainer();
            const history = {
                find: jest.fn(() => undefined),
                add: jest.fn(async () => {
                    throw new Error('disk full');
                }),
            };
            const plugin = makePlugin(makeSettings(), container, history as unknown as ProcessingHistoryService);

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            expect(result.success).toBe(true);
            expect(result.filePath).toBe('YouTube/Notes/Test Video Title.md');
            expect(getNoticeCalls().some(n => n.message.startsWith('❌'))).toBe(false);
        });

        it('refuses to start while the plugin is unloading', async () => {
            const { container, mocks } = makeContainer();
            const plugin = makePlugin(makeSettings(), container);
            Object.assign(plugin, { isUnloading: true });

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            // Returns before the warnings array is even allocated — nothing else is set.
            expect(result).toEqual({ success: false, error: 'Plugin is shutting down' });
            expect(mocks.getVideoData).not.toHaveBeenCalled();
        });
    });

    describe('transcript failures', () => {
        /** Reasons that abort the run when nothing can transcribe the video. */
        const FAILING_REASONS = ['restricted', 'private', 'unavailable', 'network', 'unknown'] as const;

        it.each(FAILING_REASONS)(
            'explains a "%s" transcript failure as a distinct Notice + result error',
            async reason => {
                const outcome: TranscriptOutcome = { ok: false, reason, message: `detail for ${reason}` };
                const { container, mocks } = makeContainer({ transcriptOutcome: outcome });
                const plugin = makePlugin(makeSettings(), container);

                const result = await plugin.processYouTubeVideo(VIDEO_URL);

                expect(result.success).toBe(false);
                expect(result.error).toBe(getNoticeCalls()[1]?.message);
                expect(result.error).not.toBe('Processing cancelled');
                expect(mocks.processWith).not.toHaveBeenCalled();
                expect(mocks.saveToFile).not.toHaveBeenCalled();
                expect(getNoticeCalls()).toHaveLength(2);
            },
        );

        it('gives every failing reason a different user-facing message', async () => {
            const messages = new Set<string>();
            for (const reason of FAILING_REASONS) {
                resetNoticeCalls();
                const { container } = makeContainer({ transcriptOutcome: { ok: false, reason } });
                const plugin = makePlugin(makeSettings(), container);
                const result: ProcessingResult = await plugin.processYouTubeVideo(VIDEO_URL);
                messages.add(result.error ?? '');
            }
            expect(messages.size).toBe(FAILING_REASONS.length);
        });

        it('refuses to write a note from metadata when there are no captions and no transcriber', async () => {
            const { container, mocks } = makeContainer({
                transcriptOutcome: { ok: false, reason: 'no-captions' },
            });
            const result = await makePlugin(makeSettings(), container).processYouTubeVideo(VIDEO_URL);

            expect(result.success).toBe(false);
            expect(result.error).toContain('No captions available');
            expect(result.error).toContain('Add a Gemini API key');
            expect(result.error).toContain('No note was written');
            expect(mocks.processWith).not.toHaveBeenCalled();
            expect(mocks.saveToFile).not.toHaveBeenCalled();
            // One Notice for the start, one carrying the whole story — not one per step.
            expect(getNoticeCalls().map(call => call.message)).toEqual([expect.any(String), result.error]);
        });

        it('treats a whitespace-only transcript as "no captions"', async () => {
            const { container, mocks } = makeContainer({
                transcriptOutcome: { ok: true, transcript: { fullText: '   \n\t', segments: [] } },
            });
            const result = await makePlugin(makeSettings(), container).processYouTubeVideo(VIDEO_URL);

            expect(result.success).toBe(false);
            expect(result.error).toContain('No captions available');
            expect(mocks.processWith).not.toHaveBeenCalled();
        });

        it('still writes a metadata-only note, with a warning, when a transcript is not required', async () => {
            const { container, mocks } = makeContainer({
                transcriptOutcome: { ok: false, reason: 'no-captions' },
            });
            const plugin = makePlugin(makeSettings({ requireTranscript: false }), container);

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            expect(result.success).toBe(true);
            expect(result.transcriptSource).toBeUndefined();
            expect(result.warnings?.join(' ')).toContain('title and description only');
            expect(mocks.processWith).toHaveBeenCalledTimes(1);
        });
    });

    describe('transcribing videos without captions', () => {
        const GEMINI_TRANSCRIPT = {
            fullText: 'spoken words from the audio',
            segments: [{ start: 0, duration: 4, text: 'spoken words from the audio' }],
            isAutoGenerated: true,
            source: 'gemini' as const,
            transcribedBy: 'Google Gemini / gemini-3.5-flash-lite',
        };

        function transcriber(transcribe: jest.Mock = jest.fn(async () => GEMINI_TRANSCRIPT)) {
            return { isAvailable: jest.fn(() => true), transcribe };
        }

        it('transcribes the audio and builds the note from that transcript', async () => {
            const transcriptionService = transcriber();
            const { container, mocks } = makeContainer({
                transcriptOutcome: { ok: false, reason: 'no-captions' },
                transcriptionService,
            });
            const spy = makeProgressSpy();

            const result = await makePlugin(makeSettings(), container).processYouTubeVideo(VIDEO_URL, {
                onProgress: spy.onProgress,
            });

            expect(result.success).toBe(true);
            expect(result.transcriptSource).toBe('gemini');
            expect(transcriptionService.transcribe).toHaveBeenCalledWith(VIDEO_ID, {
                signal: expect.anything(),
                durationSeconds: VIDEO_DATA.duration,
            });
            expect(mocks.createAnalysisPrompt).toHaveBeenCalledWith(
                expect.objectContaining({
                    transcript: GEMINI_TRANSCRIPT.fullText,
                    segments: GEMINI_TRANSCRIPT.segments,
                }),
            );
            expect(mocks.processAIResponse.mock.calls[0]?.[4]).toMatchObject({ transcriptSource: 'gemini' });
            expect(result.warnings?.join(' ')).toContain("transcribed from the video's audio by Google Gemini");
            // The transcript already holds the video's audio: never send the video a second time.
            expect(mocks.createAnalysisPrompt).toHaveBeenCalledWith(expect.objectContaining({ videoAttached: false }));
            expect(mocks.processWith.mock.calls[0]?.[3]).toMatchObject({ attachVideo: false });
            const details = spy.updates.filter(u => u.stage === 'transcript').map(u => u.detail ?? '');
            expect(details.some(detail => detail.includes('Gemini is transcribing'))).toBe(true);
        });

        it.each(['unknown', 'network'] as const)(
            'also transcribes when YouTube refuses the captions ("%s", e.g. a 429)',
            async reason => {
                const transcriptionService = transcriber();
                const { container } = makeContainer({
                    transcriptOutcome: { ok: false, reason, message: 'HTTP Error 429: Too Many Requests' },
                    transcriptionService,
                });
                const result = await makePlugin(makeSettings(), container).processYouTubeVideo(VIDEO_URL);

                expect(result.success).toBe(true);
                expect(result.transcriptSource).toBe('gemini');
            },
        );

        it.each(['restricted', 'private', 'unavailable'] as const)(
            'never tries to transcribe a "%s" video',
            async reason => {
                const transcriptionService = transcriber();
                const { container } = makeContainer({ transcriptOutcome: { ok: false, reason }, transcriptionService });
                const result = await makePlugin(makeSettings(), container).processYouTubeVideo(VIDEO_URL);

                expect(result.success).toBe(false);
                expect(transcriptionService.transcribe).not.toHaveBeenCalled();
            },
        );

        it('fails with both reasons when the transcription fails too', async () => {
            const transcriptionService = transcriber(
                jest.fn(async () => {
                    throw new Error('Google Gemini: Rate limit reached.');
                }),
            );
            const { container, mocks } = makeContainer({
                transcriptOutcome: { ok: false, reason: 'no-captions' },
                transcriptionService,
            });
            const result = await makePlugin(makeSettings(), container).processYouTubeVideo(VIDEO_URL);

            expect(result.success).toBe(false);
            expect(result.error).toContain('No captions available');
            expect(result.error).toContain('Transcribing the audio failed too — Google Gemini: Rate limit reached.');
            expect(mocks.processWith).not.toHaveBeenCalled();
        });

        it('does not transcribe when the setting is off, and says how to turn it on', async () => {
            const transcriptionService = transcriber();
            const { container } = makeContainer({
                transcriptOutcome: { ok: false, reason: 'no-captions' },
                transcriptionService,
            });
            const plugin = makePlugin(makeSettings({ transcribeWithoutCaptions: false }), container);

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            expect(result.success).toBe(false);
            expect(result.error).toContain('Transcribe videos without captions');
            expect(transcriptionService.transcribe).not.toHaveBeenCalled();
        });

        it('warns when the transcription stopped before the end of the video', async () => {
            const transcriptionService = transcriber(jest.fn(async () => ({ ...GEMINI_TRANSCRIPT, truncated: true })));
            const { container } = makeContainer({
                transcriptOutcome: { ok: false, reason: 'no-captions' },
                transcriptionService,
            });
            const result = await makePlugin(makeSettings(), container).processYouTubeVideo(VIDEO_URL);

            expect(result.success).toBe(true);
            expect(result.warnings?.join(' ')).toContain('stopped before the end of the video');
            expect(result.warnings?.join(' ')).not.toContain('source ceiling');
        });

        it('reports a cancel during transcription as a cancel, not a failure', async () => {
            const controller = new AbortController();
            const transcriptionService = transcriber(
                jest.fn(async () => {
                    controller.abort();
                    throw new Error('aborted');
                }),
            );
            const { container, mocks } = makeContainer({
                transcriptOutcome: { ok: false, reason: 'no-captions' },
                transcriptionService,
            });
            const result = await makePlugin(makeSettings(), container).processYouTubeVideo(VIDEO_URL, {
                signal: controller.signal,
            });

            expect(result.success).toBe(false);
            expect(result.error).toBe('Processing cancelled');
            expect(mocks.processWith).not.toHaveBeenCalled();
        });
    });

    describe('guards', () => {
        it('rejects invalid configuration before any work', async () => {
            const { container, mocks } = makeContainer();
            const plugin = makePlugin(makeSettings({ geminiApiKey: 'not-a-real-key', outputPath: '' }), container);

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            expect(result.success).toBe(false);
            expect(result.error).toContain('Configuration invalid');
            expect(getNoticeCalls()[1]?.message).toContain('Configuration invalid');
            expect(mocks.getVideoData).not.toHaveBeenCalled();
        });

        it('fails when no video id can be extracted', async () => {
            const { container, mocks } = makeContainer();
            (container.videoService.extractVideoId as jest.Mock<() => string | null>).mockReturnValue(null);
            const plugin = makePlugin(makeSettings(), container);

            const result = await plugin.processYouTubeVideo('https://example.com/not-a-video');

            expect(result.success).toBe(false);
            expect(result.error).toBe('Could not extract video ID from URL. Please check the URL format.');
            expect(mocks.getVideoData).not.toHaveBeenCalled();
        });

        it('fails when the service container is missing', async () => {
            const plugin = makePlugin(makeSettings(), undefined as unknown as ServiceContainer);

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            expect(result.success).toBe(false);
            expect(result.error).toBe('Service container not initialized');
        });

        it('warns about a duplicate before doing any AI work', async () => {
            const { container, mocks } = makeContainer();
            const history = {
                find: jest.fn(() => ({
                    videoId: VIDEO_ID,
                    title: 'Test Video Title',
                    url: VIDEO_URL,
                    format: 'executive-summary',
                    provider: 'Google Gemini',
                    model: 'gemini-2.0-flash',
                    filePath: 'YouTube/Notes/Existing note.md',
                    processedAt: '2024-03-04T05:06:07.000Z',
                })),
                add: jest.fn(async () => undefined),
            };
            const plugin = makePlugin(makeSettings(), container, history as unknown as ProcessingHistoryService);

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            expect(result.duplicateOfPath).toBe('YouTube/Notes/Existing note.md');
            expect(result.warnings?.join(' ')).toContain('This video was already processed on');
            expect(getNoticeCalls().some(call => call.message.includes('ℹ️ Duplicate'))).toBe(true);
            // A duplicate warns but never blocks the run.
            expect(result.success).toBe(true);
            expect(mocks.processWith).toHaveBeenCalledTimes(1);
        });

        it('stays silent about duplicates when warnOnDuplicates is off', async () => {
            const { container } = makeContainer();
            const history = { find: jest.fn(() => ({ filePath: 'x.md', processedAt: '2024-03-04' })) };
            const plugin = makePlugin(
                makeSettings({ warnOnDuplicates: false }),
                container,
                history as unknown as ProcessingHistoryService,
            );

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            expect(result.duplicateOfPath).toBeUndefined();
            expect(result.warnings).toEqual([]);
            expect(getNoticeCalls().some(call => call.message.includes('Duplicate'))).toBe(false);
        });

        it('survives a metadata fetch failure and reports it', async () => {
            const { container, mocks } = makeContainer();
            (container.videoService.getVideoData as jest.Mock<() => Promise<unknown>>).mockRejectedValue(
                new Error('video not found'),
            );
            const plugin = makePlugin(makeSettings(), container);

            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            expect(result.success).toBe(false);
            expect(result.error).toBe('video not found');
            expect(mocks.fetchTranscriptOutcome).not.toHaveBeenCalled();
        });

        it('never throws, even when the transcript service rejects', async () => {
            const { container } = makeContainer();
            (container.videoService.fetchTranscriptOutcome as jest.Mock<() => Promise<unknown>>).mockRejectedValue(
                new Error('boom'),
            );
            const plugin = makePlugin(makeSettings(), container);

            // The typed path failing falls back to the legacy `{ fullText }` API,
            // which this stub does not implement — no transcript, so a clean failure.
            const result = await plugin.processYouTubeVideo(VIDEO_URL);

            expect(result.success).toBe(false);
            expect(result.error).toContain('No note was written');
        });
    });
});
