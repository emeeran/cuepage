/**
 * `checkNoteStructure` (the eval's note checker), plus consistency checks that
 * keep FORMAT_CONFIG honest about the templates it describes.
 */

import { describe, it, expect } from '@jest/globals';

import { checkNoteStructure, countWords, sectionTitles } from '../../../src/templates/format-check';
import { FORMAT_CONFIG } from '../../../src/templates/format-config';
import { FORMAT_TEMPLATES } from '../../../src/templates/format-templates';
import type { OutputFormat } from '../../../src/types';

const FORMATS = Object.keys(FORMAT_TEMPLATES) as OutputFormat[];

const QUICK_NOTE = [
    '> [!abstract] TL;DR',
    '> Restore drills, not backups, are what protect you.',
    '',
    '## Key Points',
    '',
    '1. **3-2-1 rule**: three copies, two media, one off site.',
    '',
    '## Standout',
    '',
    '| Type | Content |',
    '|------|---------|',
    '| **Quote** | "Nobody cares about backups, everybody cares about restores." |',
    '',
    '## Next Action',
    '',
    '- [ ] Restore one real service onto another machine this weekend.',
].join('\n');

describe('template / config consistency', () => {
    it.each(FORMATS)('%s: every expected section appears in the template skeleton', format => {
        expect(checkNoteStructure(FORMAT_TEMPLATES[format], format).missingSections).toEqual([]);
    });

    it.each(FORMATS.filter(format => FORMAT_CONFIG[format].maxWords))(
        '%s: the template states the same word limit as the config',
        format => {
            expect(FORMAT_TEMPLATES[format]).toContain(`Maximum ${FORMAT_CONFIG[format].maxWords} words`);
        },
    );
});

describe('checkNoteStructure', () => {
    it('passes a well-formed note', () => {
        const result = checkNoteStructure(QUICK_NOTE, 'quick-notes');
        expect(result.problems).toEqual([]);
        expect(result.warnings).toEqual([]);
        expect(result.missingSections).toEqual([]);
    });

    it('finds sections by heading or callout title, case-insensitively', () => {
        expect(sectionTitles('## key points\n> [!abstract]- TL;DR\n### Standout ##')).toEqual([
            'key points',
            'TL;DR',
            'Standout',
        ]);
    });

    it('reports missing sections, and a missing tail as a likely cut-off', () => {
        const cut = QUICK_NOTE.slice(0, QUICK_NOTE.indexOf('## Standout'));
        const result = checkNoteStructure(cut, 'quick-notes');
        expect(result.missingSections).toEqual(['Standout', 'Next Action']);
        expect(result.looksTruncated).toBe(true);
        expect(result.problems[0]).toMatch(/cut off/);
    });

    it('does not call a gap in the middle a cut-off', () => {
        const result = checkNoteStructure(QUICK_NOTE.replace('## Key Points', '## Points'), 'quick-notes');
        expect(result.missingSections).toEqual(['Key Points']);
        expect(result.looksTruncated).toBe(false);
    });

    it('enforces the word limit', () => {
        const long = `${QUICK_NOTE}\n\n${'word '.repeat(300)}`;
        expect(checkNoteStructure(long, 'quick-notes').problems).toContainEqual(expect.stringMatching(/300-word/));
    });

    it('flags unfilled placeholders but not markdown or allowed brackets', () => {
        const body = [
            QUICK_NOTE,
            '**Insight**: [Non-obvious takeaway]',
            'Allowed: [link](https://x.example) [[Wiki]] [VERIFY] [04:12] [1] *[Visual: slide]* `arr[i]`',
            '```bash\n[ -f x ] && echo [placeholder in code]\n```',
        ].join('\n');
        expect(checkNoteStructure(body, 'quick-notes').leftoverPlaceholders).toEqual(['[Non-obvious takeaway]']);
    });

    it('flags example diagram nodes, preambles and fenced replies', () => {
        const fenced = '```markdown\nSure, here is the note.\n```';
        const result = checkNoteStructure(fenced, 'quick-notes');
        expect(result.wrappedInFence).toBe(true);

        const preamble = checkNoteStructure(`Sure! Here is your note.\n\n${QUICK_NOTE}`, 'quick-notes');
        expect(preamble.hasPreamble).toBe(true);

        const diagram = checkNoteStructure(
            '```mermaid\ngraph TD\n A[Example Central Theme] --> B["Example Concept"]\n```',
            'atom-notes',
        );
        expect(diagram.exampleDiagramNodes).toBe(2);
    });

    it('warns (does not fail) on "Not covered in the video."', () => {
        const result = checkNoteStructure(`${QUICK_NOTE}\n\nNot covered in the video.`, 'quick-notes');
        expect(result.problems).toEqual([]);
        expect(result.warnings).toEqual(['"Not covered in the video." used 1×']);
    });

    it('counts words, ignoring markdown punctuation', () => {
        expect(countWords('## Key Points\n\n- [ ] **Do** it — now | 3')).toBe(6);
    });
});
