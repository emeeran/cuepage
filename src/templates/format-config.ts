/**
 * Format-specific configuration: output-token floors, temperature caps,
 * transcript budgets and expected sections.
 *
 * Aligned with the templates in format-templates.ts.
 */

import { OutputFormat } from '../types';

export interface FormatConfig {
    transcriptBudget?: number;
    expectedSections?: string[];
    /** Whether this format already includes a Resources/Citations section in its template */
    hasBuiltInResources?: boolean;
    /** Word ceiling the template states; checked by `checkNoteStructure` (format-check.ts). */
    maxWords?: number;
    /**
     * Output-token floor. The "Max tokens" setting (default 4096) is raised to
     * this for formats whose skeleton cannot fit in less — a reply cut off at
     * the limit loses its last sections. Never lowers a larger setting.
     */
    minOutputTokens?: number;
    /**
     * Output-token floor that grows with the transcript, as output tokens per
     * transcript character (≈ 1 token per 4 characters, plus headings and margin).
     * For formats that restate the transcript rather than summarise it.
     */
    outputTokensPerTranscriptChar?: number;
    /** Temperature ceiling, for formats that must stay faithful to the source wording. */
    maxTemperature?: number;
}

export const FORMAT_CONFIG: Readonly<Record<OutputFormat, FormatConfig>> = {
    'executive-summary': {
        expectedSections: [
            'Executive Summary',
            'Strategic Insights',
            'Impact Assessment',
            'Key References',
            'Action Items',
        ],
        hasBuiltInResources: true,
    },
    'technical-analysis': {
        minOutputTokens: 8192,
        transcriptBudget: 120_000,
        expectedSections: [
            'Technical Overview',
            'Tech Stack',
            'Architecture',
            // Implementation is optional: the template omits it for analysis-only videos.
            'Engineering Decisions',
            'Resources',
        ],
        hasBuiltInResources: true,
    },
    '3c-accelerated-learning': {
        minOutputTokens: 6144,
        transcriptBudget: 120_000,
        expectedSections: ['COMPRESS', 'CONNECT', 'COMPOUND'],
        hasBuiltInResources: false,
    },
    'atom-notes': {
        minOutputTokens: 6144,
        transcriptBudget: 120_000,
        expectedSections: ['Atomic Ideas', 'Concept Map', 'Notable Captures', 'Implementation Seeds'],
        hasBuiltInResources: false,
    },
    article: {
        minOutputTokens: 8192,
        transcriptBudget: 150_000,
        expectedSections: [
            'Executive Summary',
            'The Deep Dive',
            'Perspective & Tone Analysis',
            'Contextual Implications',
            'Critical Nuance',
            // Technical Glossary is optional: the template omits it when there is no jargon.
            'Resources & Citations',
            'Actionable Takeaways',
        ],
        hasBuiltInResources: true,
    },
    'complete-transcription': {
        minOutputTokens: 8192,
        outputTokensPerTranscriptChar: 0.33,
        maxTemperature: 0.2,
        // Equal to MAX_TRANSCRIPT_CHARS in transcript-service.ts — the source
        // transcript never exceeds it, so a larger budget here could only ever
        // promise characters that do not exist.
        transcriptBudget: 150_000,
        expectedSections: ['Overview', 'Structured Transcript', 'Key Terms', 'Resources Mentioned'],
        hasBuiltInResources: true,
    },
    'quick-notes': {
        transcriptBudget: 100_000,
        expectedSections: ['TL;DR', 'Key Points', 'Standout', 'Next Action'],
        hasBuiltInResources: false,
        maxWords: 300,
    },
} as const;

/**
 * Hard ceiling on the raised output budget. 16k output tokens is accepted by
 * every provider's current default model; asking for more than a model allows
 * fails the whole request on some APIs, which is worse than a cut-off note.
 */
export const MAX_OUTPUT_TOKENS = 16_384;

export interface GenerationParams {
    maxTokens: number;
    temperature: number;
}

/**
 * The generation parameters a run should use for `format`: the configured
 * values, with the output budget raised to the format's floor and the
 * temperature capped for formats that must stay faithful to the source.
 */
export const resolveGenerationParams = (
    format: OutputFormat,
    configured: GenerationParams,
    transcriptChars = 0,
): GenerationParams => {
    const config = FORMAT_CONFIG[format];
    const scaled = Math.ceil(transcriptChars * (config.outputTokensPerTranscriptChar ?? 0));
    const floor = Math.min(MAX_OUTPUT_TOKENS, Math.max(config.minOutputTokens ?? 0, scaled));
    return {
        maxTokens: Math.max(configured.maxTokens, floor),
        temperature: Math.min(configured.temperature, config.maxTemperature ?? Number.POSITIVE_INFINITY),
    };
};
