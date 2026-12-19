import type { TranscriptSegment } from '../types';

/**
 * Timestamp helpers for notes: `MM:SS` labels, `t=` links into the video, the
 * `## Timestamps` section and the minute-marked transcript the prompt cites from.
 * Split out of prompt-service.ts; re-exported from there.
 */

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
export const sanitizeInlineText = (value: string): string =>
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
