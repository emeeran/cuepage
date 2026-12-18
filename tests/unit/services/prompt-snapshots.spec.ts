/**
 * Snapshot of the fully assembled prompt for every output format.
 *
 * Any change to a template, the shared rules, the timestamp instruction or the
 * assembly order shows up as a snapshot diff in review — so a prompt change is
 * always a deliberate, visible one. After an intended change, update with
 * `npx jest prompt-snapshots -u` and read the diff before committing.
 *
 * Layout: one full snapshot per format (multimodal provider, balanced mode, no
 * timestamps), then each variant as a line diff against that base, so the
 * snapshot file shows exactly what a switch adds or removes.
 */

import { describe, it, expect } from '@jest/globals';

import { AIPromptService } from '../../../src/services/prompt-service';
import { FORMAT_TEMPLATES } from '../../../src/templates/format-templates';
import type { OutputFormat, PerformanceMode } from '../../../src/types';
import { EVAL_SEGMENTS, EVAL_VIDEO_DATA, EVAL_VIDEO_URL } from '../../fixtures/eval-talk';

const FORMATS = Object.keys(FORMAT_TEMPLATES) as OutputFormat[];

// A short slice keeps the snapshots about the prompt, not the transcript.
const SEGMENTS = EVAL_SEGMENTS.slice(0, 4);
const TRANSCRIPT = SEGMENTS.map(segment => segment.text).join(' ');

const MULTIMODAL = 'Google Gemini';
const TEXT_ONLY = 'Groq';

interface Variant {
    providerName?: string;
    timestamps?: boolean;
    performanceMode?: PerformanceMode;
    userInstructions?: string;
    customPrompt?: string;
}

const build = (format: OutputFormat, variant: Variant = {}): string =>
    new AIPromptService().createAnalysisPrompt({
        videoData: EVAL_VIDEO_DATA,
        videoUrl: EVAL_VIDEO_URL,
        format,
        transcript: TRANSCRIPT,
        segments: variant.timestamps ? SEGMENTS : undefined,
        performanceMode: variant.performanceMode ?? 'balanced',
        providerName: variant.providerName ?? MULTIMODAL,
        userInstructions: variant.userInstructions,
        customPrompts: variant.customPrompt ? { [format]: variant.customPrompt } : undefined,
    });

/**
 * Lines only in `variant` (+) and only in `base` (-), each in document order.
 * Not a minimal diff — a reviewable one: blank lines are skipped, and a line
 * that only moved is not reported.
 */
const lineDiff = (base: string, variant: string): string => {
    const baseLines = new Set(base.split('\n'));
    const variantLines = new Set(variant.split('\n'));
    const removed = base.split('\n').filter(line => line.trim() && !variantLines.has(line));
    const added = variant.split('\n').filter(line => line.trim() && !baseLines.has(line));
    return [...removed.map(line => `- ${line}`), ...added.map(line => `+ ${line}`)].join('\n');
};

describe('assembled prompt snapshots', () => {
    describe.each(FORMATS)('%s', format => {
        const base = build(format);

        it('base prompt (multimodal provider, balanced, no timestamps)', () => {
            expect(base).toMatchSnapshot();
        });

        it('with timestamp links', () => {
            expect(lineDiff(base, build(format, { timestamps: true }))).toMatchSnapshot();
        });

        it('for a text-only provider', () => {
            expect(lineDiff(base, build(format, { providerName: TEXT_ONLY }))).toMatchSnapshot();
        });

        it('for a text-only provider with timestamp links', () => {
            expect(lineDiff(base, build(format, { providerName: TEXT_ONLY, timestamps: true }))).toMatchSnapshot();
        });
    });

    describe('settings that apply to every format (shown on executive-summary)', () => {
        const format: OutputFormat = 'executive-summary';
        const base = build(format);

        it.each<PerformanceMode>(['fast', 'quality'])('%s mode', performanceMode => {
            expect(lineDiff(base, build(format, { performanceMode }))).toMatchSnapshot();
        });

        it('quality mode on a text-only provider', () => {
            const textOnlyBase = build(format, { providerName: TEXT_ONLY });
            expect(
                lineDiff(textOnlyBase, build(format, { providerName: TEXT_ONLY, performanceMode: 'quality' })),
            ).toMatchSnapshot();
        });

        it('user instructions', () => {
            expect(
                lineDiff(base, build(format, { userInstructions: 'Focus on the cost figures.\nWrite in Spanish.' })),
            ).toMatchSnapshot();
        });

        it('custom prompt with timestamp links (the template is replaced, the shared rules stay)', () => {
            const custom = 'Summarise this video in five bullet points. No timestamps.';
            expect(build(format, { customPrompt: custom, timestamps: true })).toMatchSnapshot();
        });
    });

    it('never mentions a YouTube URL for the eval fixture (Gemini would try to attach the video)', () => {
        for (const format of FORMATS) {
            expect(build(format, { timestamps: true }).toLowerCase()).not.toMatch(/youtube\.com\/|youtu\.be\//);
        }
    });
});
