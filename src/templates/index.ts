/**
 * Frontmatter generation for Obsidian notes
 *
 * Generates YAML frontmatter enriched with video metadata,
 * aligned with the vault's wiki schema where applicable.
 */

import { OutputFormat, VideoData } from '../types';

/** YouTube embed configuration */
const YOUTUBE_EMBED = {
    BASE_URL: 'https://www.youtube-nocookie.com/embed/',
    IFRAME_WIDTH: 640,
    IFRAME_HEIGHT: 360,
    IFRAME_ATTRIBUTES: [
        'allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"',
        'allowfullscreen',
        'frameborder="0"',
        'referrerpolicy="strict-origin-when-cross-origin"',
    ].join(' '),
} as const;

/**
 * Quote a value as a YAML double-quoted scalar.
 * Video metadata (title, channel, model names...) comes from the network, so it
 * must not be able to break out of the frontmatter or inject extra keys.
 * JSON string encoding is a safe YAML double-quoted scalar encoding.
 */
export const escapeYamlScalar = (value: string): string => JSON.stringify(String(value ?? ''));

/**
 * Escape a value for use inside a double-quoted HTML attribute.
 */
const escapeHtmlAttr = (value: string): string =>
    String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

/**
 * `generateFrontmatter`'s positional arguments, as a labelled tuple: seven
 * parameters is past the lint budget, but every caller passes them in this
 * order and the signature stays the same for them.
 */
/** What a note's frontmatter is built from. */
export interface FrontmatterInput {
    title: string;
    /** The video URL, written as `source:`. */
    source: string;
    videoId: string;
    format: OutputFormat;
    provider: string;
    model: string;
    /** Adds channel, duration and publish date when present. */
    videoData?: VideoData;
}

/** The note `type:` for formats that are not an ordinary note. */
const NOTE_TYPES: Partial<Record<OutputFormat, string>> = {
    'complete-transcription': 'youtube-transcript',
    'quick-notes': 'youtube-quick-note',
};

/** Extra tags per format, after the always-present `youtube`. */
const FORMAT_TAGS: Partial<Record<OutputFormat, string[]>> = {
    'complete-transcription': ['transcript'],
    'quick-notes': ['quick-note'],
};

/** Channel, duration and publish date lines, for whichever the video data has. */
function enrichedMetadataLines(videoData?: VideoData): string[] {
    const lines: string[] = [];
    if (videoData?.channelName) lines.push(`channel: ${escapeYamlScalar(videoData.channelName)}`);
    if (videoData?.duration) lines.push(`duration: ${videoData.duration}`);
    if (videoData?.publishedAt) lines.push(`published: ${escapeYamlScalar(videoData.publishedAt)}`);
    return lines;
}

/**
 * Generate YAML frontmatter for Obsidian notes
 * Includes enriched metadata: channel, duration, published date
 */
export const generateFrontmatter = ({
    title,
    source,
    videoId,
    format,
    provider,
    model,
    videoData,
}: FrontmatterInput): string => {
    const today = new Date().toISOString().split('T')[0];

    const lines: string[] = ['---'];
    lines.push(`title: ${escapeYamlScalar(title)}`);
    lines.push(`source: ${escapeYamlScalar(source)}`);
    lines.push(`created: "${today}"`);
    lines.push(`type: ${NOTE_TYPES[format] ?? 'youtube-note'}`);
    lines.push(`format: ${format}`);
    lines.push(`tags: [${['youtube', ...(FORMAT_TAGS[format] ?? [])].join(', ')}]`);
    lines.push(`video_id: ${escapeYamlScalar(videoId)}`);
    lines.push(`ai_provider: ${escapeYamlScalar(provider)}`);
    lines.push(`ai_model: ${escapeYamlScalar(model)}`);
    lines.push(...enrichedMetadataLines(videoData));

    lines.push('---');
    return lines.join('\n');
};

/**
 * Generate responsive video iframe embed
 */
export const generateVideoIframe = (videoId: string, title: string): string => {
    const embedUrl = `${YOUTUBE_EMBED.BASE_URL}${escapeHtmlAttr(videoId)}`;
    const { IFRAME_WIDTH, IFRAME_HEIGHT, IFRAME_ATTRIBUTES } = YOUTUBE_EMBED;
    const iframeOpenTag = [
        '<iframe',
        `width="${IFRAME_WIDTH}"`,
        `height="${IFRAME_HEIGHT}"`,
        `src="${embedUrl}"`,
        `title="${escapeHtmlAttr(title)}"`,
        IFRAME_ATTRIBUTES,
    ].join(' ');
    return `<div style="text-align: center; margin-bottom: 24px;">
${iframeOpenTag}></iframe>
</div>`;
};
