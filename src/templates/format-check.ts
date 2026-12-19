/**
 * Structural checks for a model-written note body — the part of the note the
 * model is trusted with, BEFORE `processAIResponse` adds frontmatter, embed and
 * Source. Pure and cheap: used by the prompt eval script
 * (`npm run eval:prompts`) and by the template/config consistency tests.
 *
 * These are heuristics for catching prompt regressions across many runs, not a
 * validator for a single note: a check that fires once is a hint, one that fires
 * on every run of a format is a prompt problem.
 */

import type { OutputFormat } from '../types';
import { FORMAT_CONFIG } from './format-config';

export interface NoteCheckResult {
    format: OutputFormat;
    /** Expected sections (FORMAT_CONFIG) with no matching heading or callout title. */
    missingSections: string[];
    /**
     * True when the missing sections are exactly the tail of the expected list —
     * the shape a reply cut off by the output-token limit leaves behind.
     */
    looksTruncated: boolean;
    wordCount: number;
    /** The format's word ceiling, when it has one (FORMAT_CONFIG.maxWords). */
    maxWords?: number;
    /** Template placeholders the model left unfilled, e.g. `[Descriptive Title]`. */
    leftoverPlaceholders: string[];
    /** Mermaid nodes copied from the template's example (`A[Example …]`). */
    exampleDiagramNodes: number;
    /** How often the shared "Not covered in the video." fallback was used. */
    notCoveredCount: number;
    /** Opens with chatter ("Sure, here is…") instead of the note. */
    hasPreamble: boolean;
    /** The whole reply is wrapped in a code fence. */
    wrappedInFence: boolean;
    /** Failures: the note breaks the prompt's contract. */
    problems: string[];
    /** Worth a look, but legitimate in some notes. */
    warnings: string[];
}

/** Heading text (`## Foo`) or callout title (`> [!abstract] Foo`) on one line. */
const HEADING_TEXT = /^\s*#{1,6}\s*(.+?)\s*#*\s*$/;
const CALLOUT_TITLE = /^\s*>\s*\[![\w-]+\][+-]?\s*(.*)$/;

/**
 * Bracketed text that is not markdown syntax: not a link `[x](…)`, not a
 * wikilink `[[x]]`, not a callout `[!x]`, not a footnote `[^x]`.
 */
// The character before the `[` is matched (group 1) rather than looked behind:
// lookbehind is unsupported on iOS before 16.4, where the plugin also runs.
const BRACKETED = /(^|[^[!\\])\[([^[\]\n]{2,})\](?![([:])/g;

/** Bracketed text the templates legitimately ask for in the finished note. */
const ALLOWED_BRACKETED = [
    /^VERIFY$/i,
    /^[ xX]$/,
    /^\d{1,2}(:\d{2}){1,2}$/, // [MM:SS] / [H:MM:SS] citations
    /^\d+$/, // [1] style references
    /^Visual:/i, // Full Transcript's *[Visual: …]*
    /^transcript truncated$/i,
    /^[!^]/,
];

const PREAMBLE = /^(sure|certainly|of course|okay|ok|absolutely|here(?:'s| is| are)|below is|i(?:'ve| have) )\b/i;

export const sectionTitles = (body: string): string[] =>
    body
        .split('\n')
        .map(line => HEADING_TEXT.exec(line)?.[1] ?? CALLOUT_TITLE.exec(line)?.[1])
        .filter((title): title is string => Boolean(title?.trim()))
        .map(title => title.trim());

export const countWords = (body: string): number =>
    body.split(/\s+/).filter(token => /[\p{L}\p{N}]/u.test(token)).length;

const leftoverPlaceholders = (body: string): string[] => {
    // Code may legitimately contain brackets (arrays, shell tests).
    const prose = body.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
    const found = new Set<string>();
    for (const match of prose.matchAll(BRACKETED)) {
        const inner = (match[2] ?? '').trim();
        if (!ALLOWED_BRACKETED.some(pattern => pattern.test(inner))) found.add(`[${inner}]`);
    }
    return [...found];
};

const plural = (count: number, word: string): string => (count > 1 ? `${word}s` : word);

/** Human-readable failures for a checked note; see {@link NoteCheckResult.problems}. */
const describeProblems = (result: Omit<NoteCheckResult, 'problems' | 'warnings'>, firstLine: string): string[] => {
    const { missingSections, looksTruncated, wordCount, maxWords, leftoverPlaceholders: placeholders } = result;
    const problems: string[] = [];
    if (missingSections.length) {
        const cutOff = looksTruncated ? ' (looks cut off at the output-token limit)' : '';
        problems.push(`${plural(missingSections.length, 'missing section')}: ${missingSections.join(', ')}${cutOff}`);
    }
    if (maxWords && wordCount > maxWords) problems.push(`${wordCount} words, over the ${maxWords}-word limit`);
    if (placeholders.length) {
        problems.push(`${plural(placeholders.length, 'unfilled placeholder')}: ${placeholders.slice(0, 5).join(' ')}`);
    }
    if (result.exampleDiagramNodes) {
        problems.push(`${result.exampleDiagramNodes} example diagram node(s) copied from the template`);
    }
    if (result.hasPreamble) problems.push(`opens with a preamble: "${firstLine.slice(0, 60)}"`);
    if (result.wrappedInFence) problems.push('whole reply wrapped in a code fence');
    return problems;
};

const findMissingSections = (body: string, format: OutputFormat): { missing: string[]; looksTruncated: boolean } => {
    const expected = FORMAT_CONFIG[format].expectedSections ?? [];
    const titles = sectionTitles(body).map(title => title.toLowerCase());
    const missing = expected.filter(section => !titles.some(title => title.includes(section.toLowerCase())));
    const firstMissing = expected.indexOf(missing[0] ?? '');
    const looksTruncated = missing.length > 0 && firstMissing > 0 && missing.length === expected.length - firstMissing;
    return { missing, looksTruncated };
};

export const checkNoteStructure = (body: string, format: OutputFormat): NoteCheckResult => {
    const trimmed = body.trim();
    const firstLine = trimmed.split('\n', 1)[0] ?? '';
    const { missing, looksTruncated } = findMissingSections(body, format);
    const notCoveredCount = (body.match(/not covered in the video/gi) ?? []).length;

    const result = {
        format,
        missingSections: missing,
        looksTruncated,
        wordCount: countWords(body),
        maxWords: FORMAT_CONFIG[format].maxWords,
        leftoverPlaceholders: leftoverPlaceholders(body),
        exampleDiagramNodes: (body.match(/\[\s*"?Example\b[^\]\n]*\]/g) ?? []).length,
        notCoveredCount,
        hasPreamble: PREAMBLE.test(firstLine),
        wrappedInFence: /^```/.test(trimmed) && /```$/.test(trimmed),
    };
    return {
        ...result,
        problems: describeProblems(result, firstLine),
        warnings: notCoveredCount ? [`"Not covered in the video." used ${notCoveredCount}×`] : [],
    };
};
