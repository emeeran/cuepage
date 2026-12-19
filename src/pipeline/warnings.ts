/**
 * Warning for the transcript *source* ceiling (transcript-service stops reading
 * segments past this many characters). Distinct from the per-format prompt
 * budget, which PromptService reports through `onTruncated` with real numbers.
 */
export const transcriptSourceCapWarning = (limit: number): string =>
    `Transcript capped at the source ceiling of ${limit.toLocaleString()} characters — ` +
    'the analysis covers the first portion only.';

/** The reply stopped at the output-token limit, so the note's end is missing. */
export const outputTruncatedWarning = (maxTokens: number): string =>
    `⚠️ The AI stopped at its ${maxTokens.toLocaleString()}-token output limit, so the end of the note is missing. ` +
    'Raise "Max tokens" in settings, or pick a shorter format.';

/** Sections the format's skeleton asks for that the reply does not have. */
export const missingSectionsWarning = (sections: string[]): string =>
    `The note is missing ${sections.length > 1 ? 'sections' : 'a section'} this format usually has: ${sections.join(', ')}.`;

/** Warning for PromptService trimming the transcript to a format's budget. */
export const transcriptTrimmedWarning = (info: { budget: number; originalLength: number }): string =>
    `Transcript trimmed to the first ${info.budget.toLocaleString()} of ` +
    `${info.originalLength.toLocaleString()} characters for this format.`;
