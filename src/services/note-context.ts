import type { TranscriptSegment, TranscriptSource, VideoData } from '../types';

/** What `processAIResponse` knows about the video besides the model's reply. */
export interface NoteContext {
    videoData?: VideoData;
    videoUrl?: string;
    segments?: TranscriptSegment[];
    /** Recorded as `transcript_source` so a note says what it was built from. */
    transcriptSource?: TranscriptSource;
}
