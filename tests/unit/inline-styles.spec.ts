/**
 * Guard: presentation lives in styles.css, not in `el.style` writes.
 *
 * Inline styles were not just untidy here — several were silently overridden
 * by `!important` rules in styles.css (the progress bar never filled). Source
 * may only set CSS custom properties (`style.setProperty('--ytc-…')`) for the
 * values that are computed at runtime; every class and data attribute the
 * code toggles must have a rule in the stylesheet.
 */

import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '..', '..');
const CSS = fs.readFileSync(path.join(ROOT, 'styles.css'), 'utf8');

function sourceFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return sourceFiles(full);
        return entry.name.endsWith('.ts') ? [full] : [];
    });
}

const SOURCES = sourceFiles(path.join(ROOT, 'src')).map(file => ({
    file: path.relative(ROOT, file),
    lines: fs.readFileSync(file, 'utf8').split('\n'),
}));

/** Lines that write presentation inline, with comments ignored. */
function offenders(pattern: RegExp): string[] {
    return SOURCES.flatMap(({ file, lines }) =>
        lines
            .map((line, i) => ({ line, i }))
            .filter(({ line }) => !/^\s*(\/\/|\*|\/\*)/.test(line) && pattern.test(line))
            .map(({ line, i }) => `${file}:${i + 1}: ${line.trim()}`),
    );
}

describe('no inline style writes in src/', () => {
    it('never assigns el.style.<property> or cssText', () => {
        expect(offenders(/\.style\.(?!setProperty\b|getPropertyValue\b)[A-Za-z]+\s*=(?!=)/)).toEqual([]);
        expect(offenders(/\.style\.cssText|setCssStyles\(|setAttribute\(\s*['"]style['"]/)).toEqual([]);
    });

    it('only ever sets CSS custom properties through style.setProperty', () => {
        expect(offenders(/\.style\.setProperty\(\s*['"`](?!--)/)).toEqual([]);
    });
});

describe('styles.css carries every hook the code relies on', () => {
    it.each([
        '.ytc-controls-cell',
        '.ytc-instructions-toggle',
        '.ytc-modal-light',
        '.ytc-modal-grey',
        '.ytc-modal-dark',
        '.ytc-modal-dark-teal',
        '.ytc-themed-modal .ytc-theme-select',
        '.ytc-user-instructions-wrapper.is-visible',
        '.ytc-process-btn:not(.is-visible)',
        '.ytc-status-row',
        '.ytc-model-select.is-flashing',
        '.ytc-model-count-option',
        '.ytc-model-option',
        '.ytc-user-instructions-header',
        '.ytc-clear-instructions-btn',
        '.ytc-invisible',
        '.ytc-primary-btn:disabled',
        '.ytc-url-count-hint:empty',
        '.ytc-progress-stages',
        '.ytc-progress-stage[data-state="pending"]',
        '.ytc-progress-stage[data-state="active"]',
        '.ytc-progress-stage[data-state="done"]',
        '.ytc-progress-stage[data-state="failed"]',
        '.ytc-batch-summary',
        '.ytc-batch-row',
        '.ytc-batch-row-index',
        '.ytc-muted',
        '.ytc-detail-line',
        '.ytc-detail-line.is-error',
        '.ytc-note-link',
        '.ytc-error-actions',
        '.ytc-offscreen-copy',
        '.ytc-settings-validation',
        '.ytc-settings-validation.is-empty',
        '.ytc-settings-validation-row',
        '.ytc-settings-validation-icon',
        '.ytc-settings-template-help',
        '.ytc-settings-template-input',
        '.ytc-settings-api-icon.is-geminiApiKey',
        '.ytc-settings-api-icon.is-groqApiKey',
        '.ytc-settings-api-icon.is-huggingFaceApiKey',
        '.ytc-settings-api-icon.is-openRouterApiKey',
        '.ytc-settings-api-icon.is-ollamaApiKey',
    ])('%s', selector => {
        expect(CSS).toContain(`${selector} {`);
    });

    it('sizes the progress fill from --ytc-progress, never a fixed width', () => {
        const rule = CSS.slice(CSS.indexOf('.ytc-progress-bar-fill {'));
        const body = rule.slice(0, rule.indexOf('}'));
        expect(body).toContain('width: var(--ytc-progress, 0%) !important');
        expect(body).not.toMatch(/width:\s*0%/);
    });

    it('positions the settings menu from its anchor variables', () => {
        expect(CSS).toMatch(/top: var\(--ytc-menu-top, 0\) !important/);
        expect(CSS).toMatch(/right: var\(--ytc-menu-right, 0\) !important/);
    });
});
