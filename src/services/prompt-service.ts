import { VideoData, OutputFormat, PerformanceMode, TranscriptSegment } from '../types';
import { ValidationUtils } from '../validation';
import { FORMAT_TEMPLATES, FORMAT_META } from '../templates/format-templates';
import { FORMAT_CONFIG, FormatConfig } from '../templates/format-config';
import { escapeYamlScalar, generateFrontmatter, generateVideoIframe } from '../templates';
import type { NoteContext } from './note-context';

/**
 * Optimized prompt generation service for AI processing
 *
 * Imports templates and config from dedicated modules for maintainability.
 * To customize output formats, edit src/templates/format-templates.ts.
 * To adjust token/temperature settings, edit src/templates/format-config.ts.
 */

// ============ TYPES ============

/**
 * Options for creating an analysis prompt
 */
interface AnalysisPromptOptions {
    /** Video metadata including title and description */
    videoData: VideoData;
    /** Full YouTube video URL */
    videoUrl: string;
    /** Output format for the analysis */
    format?: OutputFormat;
    /** Optional transcript text for analysis */
    transcript?: string;
    /** Performance mode affecting prompt detail level */
    performanceMode?: PerformanceMode;
    /** AI provider name for conditional instructions */
    providerName?: string;
    /**
     * `false` when the model will get text only, whatever the provider — the
     * transcript was made from the video, so it is not attached again. Drops the
     * watch-and-listen instructions, which would otherwise invite invention.
     */
    videoAttached?: boolean;
    /** Custom user instructions injected into prompt */
    userInstructions?: string;
    /**
     * Per-format prompt overrides. A non-empty entry replaces that format's
     * built-in template body (metadata + transcript + shared rules still apply).
     */
    customPrompts?: Partial<Record<OutputFormat, string>>;
    /**
     * Timed transcript segments. Their presence is the "timestamps enabled"
     * signal: callers omit them when `includeTimestamps` is off.
     */
    segments?: TranscriptSegment[];
    /**
     * Called when the prompt service trimmed the transcript to a format's
     * budget, so the caller can surface real truncation info (which budget,
     * how much was cut) instead of guessing.
     */
    onTruncated?: (info: { budget: number; originalLength: number }) => void;
}

// Re-export FormatConfig for backward compatibility
export type { FormatConfig };
export { FORMAT_CONFIG };

// ============ CONSTANTS ============

/** Token limits for different contexts */
const TOKEN_LIMITS = {
    /** Default transcript budget when a format doesn't define its own */
    MAX_TRANSCRIPT_LENGTH: 100_000,
} as const;

/** Placeholder tokens for template replacement */
const PLACEHOLDERS = {
    YOUTUBE_URL: '{{YOUTUBE_URL}}',
    AI_PROVIDER: '__AI_PROVIDER__',
    AI_MODEL: '__AI_MODEL__',
} as const;

/** Default values for unknown entities */
const DEFAULTS = {
    VIDEO_ID: 'unknown',
    PROVIDER: 'unknown',
    MODEL: 'unknown',
} as const;

// ============ TIMESTAMP HELPERS ============

/**
 * Format seconds as a clickable timestamp label: MM:SS, switching to HH:MM:SS
 * once the video passes one hour. Invalid input collapses to 00:00.
 */
export const formatTimestamp = (seconds: number): string => {
    const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const two = (n: number) => String(n).padStart(2, '0');
    return hours > 0 ? `${hours}:${two(minutes)}:${two(secs)}` : `${two(minutes)}:${two(secs)}`;
};

/** Query parameters YouTube reads as a start position. */
const START_POSITION_PARAMS = ['t', 'start', 'time_continue'];

/**
 * Remove any start-position parameter (`t`, `start`, `time_continue`, `#t=`) from
 * a video URL. The incoming URL often carries one — a share link, or the browser
 * extension's playback position — and a deep link built on top of it would read
 * `…&t=90&t=125`, where YouTube honours the FIRST `t`: every citation would jump
 * to the same moment. Unparseable input is returned unchanged.
 */
export const stripStartPosition = (videoUrl: string): string => {
    try {
        const url = new URL(videoUrl);
        START_POSITION_PARAMS.forEach(param => url.searchParams.delete(param));
        if (/^#t=/i.test(url.hash)) url.hash = '';
        return url.toString();
    } catch {
        return videoUrl;
    }
};

/**
 * Append a `t=<seconds>` deep link to a YouTube URL, replacing any start position
 * it already carries and coping with URLs that have no query string yet
 * (`youtu.be/<id>`).
 */
export const withTimestampParam = (videoUrl: string, seconds: number): string => {
    const base = stripStartPosition(videoUrl);
    return `${base}${base.includes('?') ? '&' : '?'}t=${Math.max(0, Math.floor(seconds))}`;
};

/**
 * Strip line breaks and control characters from a value interpolated into a
 * markdown body line, so a hostile URL / provider string cannot break the note
 * out of its section or forge extra lines.
 */
const sanitizeInlineText = (value: string): string =>
    String(value ?? '')
        // eslint-disable-next-line no-control-regex -- stripping control characters is the point
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

/**
 * Escape markdown link syntax in caption text so a transcript line cannot
 * forge a link or a heading inside the generated note.
 */
const escapeMarkdownText = (value: string): string =>
    sanitizeInlineText(value)
        .replace(/([[\]])/g, '\\$1')
        .replace(/^(\s*)(#{1,6}\s)/, '$1\\$2');

/**
 * Build the deterministic `## Timestamped Transcript` section from caption
 * segments. Used for the complete-transcription format, where the index must
 * be exact rather than model-reconstructed.
 */
export const buildTimestampedSection = (videoUrl: string, segments: TranscriptSegment[]): string => {
    const lines = segments
        .filter(segment => segment && typeof segment.start === 'number')
        .map(segment => {
            const start = Math.max(0, Math.floor(segment.start));
            return `- [${formatTimestamp(start)}](${withTimestampParam(videoUrl, start)}) ${escapeMarkdownText(
                segment.text,
            )}`;
        });

    if (lines.length === 0) return '';

    return `\n## Timestamped Transcript\n\n${lines.join('\n')}\n`;
};

/**
 * Render the transcript from caption segments with an inline `[MM:SS]` marker
 * at each minute boundary: every new minute opens with a marker and the
 * captions inside that minute are joined with spaces.
 *
 * The timestamp-links instruction tells the model to use ONLY the times
 * supplied with the transcript, so the times have to actually be there — a
 * plain-text transcript gives it nothing to cite. One marker per minute (not
 * per caption) bounds the marker count to the video's minute count while
 * keeping every caption's text content intact.
 *
 * Caption text is flattened to a single line so a caption cannot break the
 * marker layout or forge a heading of its own.
 */
export const buildMinuteMarkedTranscript = (segments: TranscriptSegment[]): string => {
    const lines: string[][] = [];
    let currentMinute = Number.NaN;

    for (const segment of segments ?? []) {
        if (!segment || !Number.isFinite(segment.start)) continue;
        const text = sanitizeInlineText(segment.text);
        if (!text) continue;

        const start = Math.max(0, Math.floor(segment.start));
        const minute = Math.floor(start / 60);
        if (minute === currentMinute) {
            lines[lines.length - 1]?.push(text);
            continue;
        }
        currentMinute = minute;
        lines.push([`[${formatTimestamp(start)}]`, text]);
    }

    return lines.map(parts => parts.join(' ')).join('\n');
};

// ============ SHARED PROMPT BLOCKS ============

/**
 * Rules shared by every format (and every custom prompt). Kept in ONE place —
 * they used to be duplicated across per-mode base templates AND every format
 * template's [CONSTRAINTS] line, drifting apart over time.
 */
const SHARED_OUTPUT_RULES = `**OUTPUT FORMAT RULES:**
- Output Obsidian-flavored Markdown only: no preambles ("Sure, here is…"), no sign-off, and never wrap the response in code fences.
- When a structure skeleton is given, follow it exactly: replace every [bracketed placeholder] with real content and delete leftover instruction lines.
- Ground every claim in the video content below — never invent facts, names, numbers, versions, or quotes.
- Leave out what the video gives you nothing for — table rows, bullets, sub-parts, and any section the format says to omit — rather than padding it. Only a required ## section the video doesn't cover at all keeps its heading, with the single line "Not covered in the video."
- Do not number, label, or annotate transcript lines; numbered lists are for genuinely ordered content only.
- No YAML frontmatter, no video embed markup, and no "Source" section — the plugin adds those automatically.
- If the transcript ends with "[transcript truncated]", analyze only what is present; do not invent an ending.
- Write in the video's language (default: English).`;

/**
 * Per-mode guidance appended to the metadata block. The quality-mode line is
 * worded so `stripMultimodalInstructions` can remove it for text-only
 * providers — keep that coupling in mind when editing it.
 */
const MODE_HINTS: Readonly<Record<PerformanceMode, string>> = {
    fast: '*Mode: fast — prioritize the highest-value insights; keep the output tight.*',
    balanced: '',
    quality:
        'Process video multimodally (visual/audio) for complete understanding including on-screen text and non-verbal cues.',
} as const;

// ============ SERVICE ============

/**
 * Everything buildDataSection needs, packed as one object so the helper stays
 * under the max-params lint ceiling.
 */
interface DataSectionContext {
    videoData: VideoData;
    videoUrl: string;
    transcript?: string;
    performanceMode?: PerformanceMode;
    format: OutputFormat;
    userInstructions?: string;
    /**
     * Segments to render the transcript from. Only supplied when timestamp
     * citation is on — otherwise the plain transcript text is used unchanged.
     */
    segments?: TranscriptSegment[];
    /** True for text-only providers: the multimodal mode hint is dropped. */
    textOnlyProvider?: boolean;
    /** See {@link AnalysisPromptOptions.onTruncated}. */
    onTruncated?: (info: { budget: number; originalLength: number }) => void;
}

/**
 * Everything buildFullPrompt needs, packed as one object so the helper stays
 * under the max-params lint ceiling.
 */
interface FullPromptContext {
    dataSection: string;
    videoUrl: string;
    format: OutputFormat;
    providerName?: string;
    /** True when the model gets text only: a text-only provider, or the video is not attached. */
    textOnly: boolean;
    customPrompts?: Partial<Record<OutputFormat, string>>;
    /** True when segments are present and the format cites timestamps. */
    citeTimestamps: boolean;
}

/**
 * AI Prompt Service
 *
 * @remarks
 * Optimized prompt generation with:
 * - Single-pass template replacement using placeholder maps
 * - Pre-compiled regex patterns for performance
 * - Readonly template constants for better optimization
 */
export type { NoteContext };

export class AIPromptService {
    /**
     * The "No timestamps." clause baked into every format template's
     * [CONSTRAINTS] line. Removed whenever timestamp links are enabled, since
     * it would otherwise contradict the timestamp instruction.
     */
    private static readonly TIMESTAMPS_DISABLED_PATTERN = /\s*No timestamps[^.]*\./g;

    /**
     * Matches an existing `## Resources` / `## Source` heading. Case-insensitive
     * and tolerant of a missing space after `##`, so a heading the model (or a
     * custom prompt) emitted on its own still counts as present. `im` makes the
     * check work anywhere in the assembled note, not just at its start.
     */
    private static readonly RESOURCES_HEADING_PATTERN = /^##\s*resources\b/im;
    private static readonly SOURCE_HEADING_PATTERN = /^##\s*source\b/im;

    /**
     * Create an analysis prompt with performance optimization
     */
    createAnalysisPrompt(options: AnalysisPromptOptions): string {
        const {
            videoData,
            videoUrl,
            format = 'executive-summary',
            transcript,
            performanceMode = 'balanced',
            providerName,
            videoAttached,
            userInstructions,
            customPrompts,
            segments,
            onTruncated,
        } = options;
        const textOnly =
            videoAttached === false || (Boolean(providerName) && !this.isMultimodalProvider(providerName ?? ''));

        // Segments are only passed when settings.includeTimestamps is on. The
        // complete-transcription format is excluded: its timestamp index is
        // generated deterministically in processAIResponse, so the model is left
        // under its "No timestamps." constraint rather than invited to guess.
        const citeTimestamps = Boolean(segments?.length) && format !== 'complete-transcription';

        // Build the data section (metadata + transcript + instructions)
        const dataSection = this.buildDataSection({
            videoData,
            videoUrl,
            transcript,
            performanceMode,
            format,
            userInstructions,
            segments: citeTimestamps ? segments : undefined,
            textOnlyProvider: textOnly,
            onTruncated,
        });

        // Build full prompt with all components
        return this.buildFullPrompt({
            dataSection,
            videoUrl,
            format,
            providerName,
            textOnly,
            customPrompts,
            citeTimestamps,
        });
    }

    /**
     * Build the data section: metadata + transcript + user instructions.
     * Placed LAST in the prompt (role and output contract come first) so the
     * model's attention lands on the source material right before generation.
     */
    private buildDataSection(context: DataSectionContext): string {
        const {
            videoData,
            videoUrl,
            transcript,
            performanceMode = 'balanced',
            format,
            userInstructions,
            segments,
            textOnlyProvider,
            onTruncated,
        } = context;

        const transcriptSection = this.buildTranscriptSection(transcript, format, segments, onTruncated);
        const chapterMarkers = this.extractChapterMarkers(videoData.description);
        const modeHint = this.resolveModeHint(performanceMode, textOnlyProvider === true);

        const userInstructionsBlock = userInstructions?.trim()
            ? `\n\n**USER INSTRUCTIONS** (prioritize these over defaults):\n${userInstructions.trim()}\n`
            : '';

        const lines = [
            '**VIDEO METADATA**',
            `- Title: ${videoData.title}`,
            `- Channel: ${videoData.channelName ?? 'Unknown'}`,
            `- Duration: ${this.formatDuration(videoData.duration)}`,
            `- Published: ${videoData.publishedAt ?? 'Unknown'}`,
            `- URL: ${videoUrl}`,
            `- Description: ${videoData.description || 'None'}`,
        ];
        if (chapterMarkers) {
            lines.push(chapterMarkers.trimEnd());
        }

        const dataSection = lines.join('\n');
        return `${dataSection}${modeHint ? `\n${modeHint}` : ''}\n\n${transcriptSection.trimStart()}${userInstructionsBlock}`;
    }

    /**
     * The per-mode guidance line. Mode hints are instructions, not source
     * material, so the multimodal one is dropped for text-only providers HERE —
     * scoping the strip pass to it keeps the same pass from ever eating a
     * transcript caption that happens to read like a multimodal instruction.
     */
    private resolveModeHint(performanceMode: PerformanceMode, textOnlyProvider: boolean): string {
        const hint = MODE_HINTS[performanceMode];
        if (!hint) return '';
        if (!textOnlyProvider) return hint;
        return this.stripMultimodalInstructions(hint).trim();
    }

    /**
     * Build transcript section with truncation for token efficiency.
     * Uses the per-format transcript budget when available, and reports real
     * trimming through `onTruncated` instead of trimming silently.
     *
     * When caption segments are supplied (timestamp citation is on) the
     * transcript is rebuilt from them with inline `[MM:SS]` markers — see
     * {@link buildMinuteMarkedTranscript}. Without segments the plain text is
     * emitted byte-for-byte.
     */
    private buildTranscriptSection(
        transcript?: string,
        format?: OutputFormat,
        segments?: TranscriptSegment[],
        onTruncated?: (info: { budget: number; originalLength: number }) => void,
    ): string {
        if (!transcript?.trim()) return '';

        const budget =
            (format ? FORMAT_CONFIG[format]?.transcriptBudget : undefined) ?? TOKEN_LIMITS.MAX_TRANSCRIPT_LENGTH;

        const body = segments?.length ? buildMinuteMarkedTranscript(segments) : transcript;

        if (body.length > budget) {
            onTruncated?.({ budget, originalLength: body.length });
            return `\nVIDEO CONTENT/TRANSCRIPT:\n${body.slice(0, budget)}... [transcript truncated]`;
        }

        return `\nVIDEO CONTENT/TRANSCRIPT:\n${body}`;
    }

    /**
     * Build the complete prompt.
     *
     * Layout (role-first, data-last):
     *   1. format template  — role, output skeleton, format constraints
     *   2. timestamp links  — when enabled
     *   3. shared rules     — grounding, no preambles, no invented content
     *   4. data section     — metadata + transcript + user instructions
     *
     * Frontmatter / iframe / thumbnail / Source block are deliberately NOT in
     * the prompt: they contain nothing the model needs, and `processAIResponse`
     * assembles them deterministically after generation — so the model can't
     * mangle the frontmatter or waste tokens echoing placeholders.
     */
    private buildFullPrompt(context: FullPromptContext): string {
        const { dataSection, videoUrl, format, textOnly, customPrompts, citeTimestamps } = context;

        let template = this.resolveFormatTemplate(format, customPrompts);

        // Replace {{YOUTUBE_URL}} placeholder in format templates (built-in and custom alike)
        template = this.replacePlaceholders(template, { [PLACEHOLDERS.YOUTUBE_URL]: videoUrl });

        // Timestamp links contradict the templates' "No timestamps." constraint,
        // so drop that clause whenever the feature is on.
        if (citeTimestamps) {
            template = template.replace(AIPromptService.TIMESTAMPS_DISABLED_PATTERN, '');
            template = template.replace(/\s+$/, '');
        }

        const instructionParts: string[] = [template];

        // Centralized timestamp-link instruction (see settings.includeTimestamps)
        if (citeTimestamps) {
            instructionParts.push(this.buildTimestampInstruction(videoUrl));
        }

        instructionParts.push(SHARED_OUTPUT_RULES);

        let instructions = instructionParts.join('\n\n');

        // Strip multimodal instructions for text-only providers. Applied to the
        // instruction half ONLY: the transcript is source material, and a caption
        // that happens to read like a multimodal directive must survive. The mode
        // hint — the one instruction living in the data section — is stripped
        // separately, in buildDataSection.
        if (textOnly) {
            instructions = this.stripMultimodalInstructions(instructions);
        }

        return `${instructions}\n\n${dataSection}`;
    }

    /**
     * Pick the prompt body for a format: the user's custom prompt when present,
     * otherwise the built-in template. Metadata, transcript and the shared
     * formatting rules live in `baseContent`, so a custom prompt keeps the
     * output parseable by `processAIResponse`.
     */
    private resolveFormatTemplate(format: OutputFormat, customPrompts?: Partial<Record<OutputFormat, string>>): string {
        const custom = customPrompts?.[format]?.trim();
        if (custom) return custom;
        return this.buildFormatTemplate(format);
    }

    /**
     * Instruction appended to the prompt whenever timestamp links are enabled.
     * Centralized here so every format cites moments the same way.
     */
    private buildTimestampInstruction(videoUrl: string): string {
        // Drop any start position the URL arrived with, so the model is not shown a
        // base that already has a `t=` (see stripStartPosition).
        const base = stripStartPosition(videoUrl);
        // Short URLs (`youtu.be/<id>`) have no query string to append to.
        const joiner = base.includes('?') ? '&' : '?';
        return [
            '',
            '**TIMESTAMP LINKS** (required):',
            `- Cite key claims as clickable links in the form \`[MM:SS](${base}${joiner}t=SECONDS)\`.`,
            '- Use ONLY the segment start times supplied with the transcript — never invent or estimate one.',
            '- Label MM:SS, switching to HH:MM:SS once past one hour.',
            '- Add one wherever a reader would want to jump: each insight, quote, command or step.',
        ].join('\n');
    }

    /**
     * Build format-specific template
     */
    private buildFormatTemplate(format: OutputFormat): string {
        return FORMAT_TEMPLATES[format];
    }

    /**
     * Neutralize active content in model-generated markdown. The model's reply
     * is untrusted text that becomes a vault note, so `<script>`/`<iframe>`
     * blocks and `javascript:`/`data:text/html` link destinations are removed
     * outright — no legitimate note body needs them, and the deterministic
     * embed/Source blocks are added afterwards from known-good values.
     */
    private sanitizeGeneratedBody(body: string): string {
        return body
            .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
            .replace(/<script\b[^>]*\/?>/gi, '')
            .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe\s*>/gi, '')
            .replace(/<iframe\b[^>]*\/?>/gi, '')
            .replace(/\[([^\]]*)\]\(\s*javascript:[^)]*\)/gi, '$1')
            .replace(/\[([^\]]*)\]\(\s*data:text\/html[^)]*\)/gi, '$1');
    }

    /**
     * Single-pass placeholder replacement using a map
     */
    private replacePlaceholders(template: string, replacements: Readonly<Record<string, string>>): string {
        let result = template;
        for (const [placeholder, value] of Object.entries(replacements)) {
            const escaped = placeholder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            // A replacer function, never a bare string: values (video URLs,
            // model ids) may contain `$&`-style sequences that a string
            // replacement would expand into template text.
            result = result.replace(new RegExp(escaped, 'g'), () => value);
        }
        return result;
    }

    /**
     * Assemble the finished note from the raw AI response.
     *
     * The model is never trusted with structural elements: frontmatter, the
     * video embed, the thumbnail, and the Source attribution are all generated
     * HERE, deterministically, from known-good values — so a misbehaving model
     * cannot mangle YAML, drop the embed, or forge attribution.
     */
    processAIResponse(
        content: string,
        provider: string,
        model: string,
        format?: OutputFormat,
        context: NoteContext = {},
    ): string {
        if (!content) return content;

        const providerValue = provider ?? DEFAULTS.PROVIDER;
        const modelValue = model ?? DEFAULTS.MODEL;

        // Replace any placeholder tokens (custom prompts may still reference them)
        let updatedContent = this.replacePlaceholders(content, {
            [PLACEHOLDERS.AI_PROVIDER]: providerValue,
            [PLACEHOLDERS.AI_MODEL]: modelValue,
        });

        // The body is model output — untrusted by definition.
        updatedContent = this.sanitizeGeneratedBody(updatedContent);
        updatedContent = this.applyNoteHeader(updatedContent, format, context, providerValue, modelValue);
        updatedContent = this.appendNoteSections(updatedContent, format, context, providerValue, modelValue);

        // Validate format structure (remove duplicate iframes, check sections)
        return format ? this.validateFormatStructure(updatedContent, format) : updatedContent;
    }

    /**
     * Deterministic note header (frontmatter + embed, thumbnail for long-form
     * formats), skipped when the content already carries frontmatter. Then the
     * ai_* / transcript_source safety net corrects values in place, which also
     * repairs custom-prompt outputs that made their own frontmatter.
     */
    private applyNoteHeader(
        body: string,
        format: OutputFormat | undefined,
        context: NoteContext,
        provider: string,
        model: string,
    ): string {
        const { videoData, videoUrl, transcriptSource } = context;
        let updated = body;
        if (format && videoData && videoUrl && !this.hasFrontMatter(updated)) {
            const header = this.buildNoteHeader(format, videoData, videoUrl, provider, model);
            updated = `${header}\n\n${updated.trimStart()}`;
        }
        updated = this.ensureFrontMatterValue(updated, 'ai_provider', provider);
        updated = this.ensureFrontMatterValue(updated, 'ai_model', model);
        if (transcriptSource) {
            updated = this.ensureFrontMatterValue(updated, 'transcript_source', transcriptSource);
        }
        return updated;
    }

    /**
     * Append the Resources section ONLY if the format doesn't already have one
     * (either from its template or from the model's own output).
     */
    private appendResourcesIfMissing(
        body: string,
        format: OutputFormat,
        videoUrl: string | undefined,
        provider: string,
        model: string,
    ): string {
        if (!videoUrl || FORMAT_CONFIG[format]?.hasBuiltInResources) return body;
        if (AIPromptService.RESOURCES_HEADING_PATTERN.test(body)) return body;
        return this.appendResourcesSection(body, videoUrl, provider, model);
    }

    /** Resources, Source attribution and the timestamp index — the sections the model is never trusted with. */
    private appendNoteSections(
        body: string,
        format: OutputFormat | undefined,
        context: NoteContext,
        provider: string,
        model: string,
    ): string {
        const { videoUrl, segments } = context;
        let updated = body;

        if (format) updated = this.appendResourcesIfMissing(updated, format, videoUrl, provider, model);

        // Deterministic Source attribution — appended before the timestamp
        // index so the index lands directly above it. A Source section the
        // model (or a custom prompt) already wrote is left alone: not
        // duplicated, not deleted.
        if (videoUrl && !AIPromptService.SOURCE_HEADING_PATTERN.test(updated)) {
            updated = this.appendSourceSection(updated, videoUrl, provider, model);
        }

        // Deterministic timestamp index for full transcriptions — built here, from
        // the real caption timings, rather than trusting the model to recall them.
        if (format === 'complete-transcription' && videoUrl && segments?.length) {
            updated = this.insertTimestampedSection(updated, videoUrl, segments);
        }
        return updated;
    }

    /**
     * Build the deterministic note header: YAML frontmatter, the video embed,
     * and — for the long-form formats — the thumbnail. Long-form formats
     * surface the thumbnail because their notes are meant to stand alone.
     */
    private buildNoteHeader(
        format: OutputFormat,
        videoData: VideoData,
        videoUrl: string,
        provider: string,
        model: string,
    ): string {
        const videoId = ValidationUtils.extractVideoId(videoUrl) ?? DEFAULTS.VIDEO_ID;
        const frontmatter = generateFrontmatter({
            title: videoData.title,
            source: videoUrl,
            videoId,
            format,
            provider,
            model,
            videoData,
        });
        let header = `${frontmatter}\n\n${generateVideoIframe(videoId, videoData.title)}`;

        // The thumbnail URL is remote-controlled: flatten it so it cannot break
        // out of the image syntax, and skip the block entirely when nothing
        // usable is left.
        const thumbnail = sanitizeInlineText(videoData.thumbnail ?? '');
        if ((format === 'article' || format === 'complete-transcription') && thumbnail) {
            header += `\n\n![Video Thumbnail](${thumbnail})`;
        }

        return header;
    }

    /**
     * True when content already opens with a YAML frontmatter block
     * (`---` … `---`), so the deterministic header must not be prepended.
     *
     * The opening fence must be followed by a YAML-looking `key:` line: a bare
     * `---` is also how Markdown writes a horizontal rule, and treating a rule
     * as frontmatter skipped the deterministic note header entirely and let the
     * ai_* safety net inject keys underneath it.
     */
    private hasFrontMatter(content: string): boolean {
        return /^\s*---\s*\n[A-Za-z_][\w-]*\s*:/.test(content);
    }

    /**
     * Append the canonical Source attribution block. Values are sanitized so a
     * hostile provider/model string cannot forge extra lines or sections.
     */
    private appendSourceSection(content: string, videoUrl: string, provider: string, model: string): string {
        const processingDate = new Date().toISOString().split('T')[0];
        const sourceSection =
            '\n\n## Source\n\n' +
            '> [!info] Attribution\n' +
            `> **Video**: ${sanitizeInlineText(videoUrl)}\n` +
            `> **Generated by**: ${sanitizeInlineText(`${provider} / ${model}`)}\n` +
            `> **Generated on**: ${processingDate}\n`;
        return content.trimEnd() + sourceSection;
    }

    /**
     * Insert the deterministic timestamped transcript section just before the
     * attribution block, or append it when no `## Source` heading exists.
     */
    private insertTimestampedSection(content: string, videoUrl: string, segments: TranscriptSegment[]): string {
        const section = buildTimestampedSection(videoUrl, segments);
        if (!section) return content;

        const sourceAt = AIPromptService.findHeadingIndex(content, AIPromptService.SOURCE_HEADING_PATTERN);
        if (sourceAt <= 0) return `${content.trimEnd()}\n${section}`;

        return `${content.slice(0, sourceAt).trimEnd()}\n${section}${content.slice(sourceAt)}`;
    }

    /**
     * Index of the LAST line matching a `## Heading` pattern, or -1. Used to
     * splice sections in ahead of an existing heading wherever it sits in the
     * note — the model may emit headings in any case, with or without a space
     * after `##`.
     */
    private static findHeadingIndex(content: string, pattern: RegExp): number {
        // The shared patterns are deliberately non-global (stateless `.test`);
        // clone them with `g` for the scan.
        const matcher = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);

        let index = -1;
        let match: RegExpExecArray | null;
        while ((match = matcher.exec(content)) !== null) {
            index = match.index;
        }
        return index;
    }

    /**
     * Append the Resources section to the end of the content. Callers must
     * check {@link AIPromptService.RESOURCES_HEADING_PATTERN} first — a
     * Resources section the model already wrote is never duplicated.
     */
    private appendResourcesSection(content: string, videoUrl: string, provider: string, model: string): string {
        const processingDate = new Date().toISOString().split('T')[0];
        // URL / provider strings are remote-controlled: flatten them so they
        // cannot break out of the list or forge additional lines.
        const resourcesSection =
            '\n\n## Resources\n' +
            `- Video URL: ${sanitizeInlineText(videoUrl)}\n` +
            `- Processing Date: ${processingDate}\n` +
            `- Provider: ${sanitizeInlineText(`${provider} ${model}`)}\n`;

        const trimmedContent = content.trimEnd();
        return trimmedContent + resourcesSection;
    }

    /**
     * Ensure frontmatter key has the given value. Values are written as YAML
     * double-quoted scalars (JSON encoding) so a provider/model string coming
     * back from the network cannot break out of the frontmatter or inject keys.
     */
    private ensureFrontMatterValue(content: string, key: string, value: string): string {
        const safeValue = escapeYamlScalar(value);
        const pattern = new RegExp(`(${key}\\s*:\\s*)(["'])?([^"'\\n]*)(["'])?`, 'i');

        if (pattern.test(content)) {
            return content.replace(pattern, (_match, prefix) => `${prefix}${safeValue}`);
        }

        if (content.startsWith('---')) {
            return content.replace(/^---\s*\n/, `---\n${key}: ${safeValue}\n`);
        }

        return content;
    }

    /**
     * Get format-specific configuration
     */
    getFormatConfig(format: OutputFormat): FormatConfig {
        return FORMAT_CONFIG[format];
    }

    /**
     * Get format metadata (label and description)
     */
    getFormatMeta(format: OutputFormat): { label: string; description: string } {
        return FORMAT_META[format];
    }

    /**
     * Format duration in seconds to human-readable string (e.g., "1:23:45")
     */
    private formatDuration(seconds?: number): string {
        return seconds ? formatTimestamp(seconds) : 'Unknown';
    }

    /**
     * Extract chapter markers from video description
     */
    extractChapterMarkers(description?: string): string {
        if (!description) return '';
        const chapterPattern = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\s+(.+)$/gm;
        const chapters: string[] = [];
        let match: RegExpExecArray | null;

        while ((match = chapterPattern.exec(description)) !== null) {
            const hours = match[1] ? parseInt(match[1]) : 0;
            const minutes = parseInt(match[2] ?? '0');
            const seconds = parseInt(match[3] ?? '0');
            const title = (match[4] ?? '').trim();
            const formatted =
                hours > 0
                    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
                    : `${minutes}:${String(seconds).padStart(2, '0')}`;
            chapters.push(`- **${formatted}** ${title}`);
        }

        if (chapters.length === 0) return '';

        return `\n**Chapters:**\n${chapters.join('\n')}\n`;
    }

    /**
     * Strip multimodal instructions from template for text-only providers
     */
    stripMultimodalInstructions(template: string): string {
        const multimodalPatterns = [
            /- ANALYZE VISUALS:.*$/gm,
            /- NOTE ENVIRONMENTAL AUDIO:.*$/gm,
            /- NOTE AUDIO:.*$/gm,
            /Process video multimodally.*$/gm,
            /Process video with `use_audio_video_tokens=True`.*$/gm,
            /Watch and listen to the video.*$/gm,
            /visual\/audio\).*$/gm,
            /multimodally \(visual\/audio\).*$/gm,
        ];

        let result = template;
        for (const pattern of multimodalPatterns) {
            result = result.replace(pattern, '');
        }
        result = result.replace(/\n{3,}/g, '\n\n');
        return result;
    }

    /**
     * Check if a provider supports multimodal (vision) input
     * Recognizes all known multimodal-capable providers
     */
    private isMultimodalProvider(providerName: string): boolean {
        const lower = providerName.toLowerCase();
        const multimodalProviders = [
            'google gemini',
            'gemini',
            'openrouter', // GPT-4o, Claude 3.5, etc. via OpenRouter
            'ollama cloud', // Vision models via Ollama
        ];
        return multimodalProviders.some(p => lower === p || lower.includes(p));
    }

    /**
     * Validate format structure of AI output
     * Checks for expected ## headers, removes duplicate iframes
     */
    validateFormatStructure(content: string, format?: OutputFormat): string {
        if (!content || !format) return content;

        const config = FORMAT_CONFIG[format];
        if (!config?.expectedSections) return content;

        // Remove duplicate iframes (keep only the first)
        let result = content;
        const iframePattern =
            /<iframe[^>]*src="https:\/\/www\.youtube(?:-nocookie)?\.com\/embed\/[^"]*"[^>]*><\/iframe>/g;
        const iframes = result.match(iframePattern);
        if (iframes && iframes.length > 1) {
            let firstFound = false;
            result = result.replace(
                /(<div[^>]*>)?\s*<iframe[^>]*src="https:\/\/www\.youtube(?:-nocookie)?\.com\/embed\/[^"]*"[^>]*><\/iframe>\s*(<\/div>)?/g,
                match => {
                    if (!firstFound) {
                        firstFound = true;
                        return match;
                    }
                    return '';
                },
            );
        }

        return result;
    }
}
