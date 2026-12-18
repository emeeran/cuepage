import { YouTubePluginSettings } from '../types';

/**
 * The plugin's shipped defaults — the single source of truth. The settings
 * tab's reset, the settings UI placeholders, and the test mirror all derive
 * from this object; never hand-copy a default anywhere else.
 */
export const DEFAULT_SETTINGS: YouTubePluginSettings = {
    geminiApiKey: '',
    groqApiKey: '',
    ollamaApiKey: '',
    ollamaEndpoint: 'http://localhost:11434',
    huggingFaceApiKey: '',
    openRouterApiKey: '',
    outputPath: 'YouTube/Processed Videos',
    useEnvironmentVariables: false,
    environmentPrefix: 'YTC',
    performanceMode: 'balanced',
    enableAutoFallback: true,
    enableYtDlpFallback: false,
    ytDlpPath: 'yt-dlp',
    ytDlpCookiesFromBrowser: '',
    transcriptLanguage: '',
    includeTimestamps: true,
    warnOnDuplicates: true,
    persistTranscriptCache: false,
    requireTranscript: true,
    transcribeWithoutCaptions: true,
    customPrompts: {},
    defaultMaxTokens: 4096,
    defaultTemperature: 0.5,
};
