import { BatchItemResult, ProcessingResult } from '../../../types';
import { setButtonContent } from './modal-dom';
import {
    BatchSummary,
    formatAttribution,
    formatBatchSummary,
    formatRetryLabel,
    noteNameFromPath,
    summarizeBatch,
} from './youtube-modal-utils';

/**
 * Renderers for the result box under the progress bar: attribution, fallbacks,
 * warnings, the batch list and the failure view. They take the box and the
 * data and build DOM; all behaviour comes in through callbacks.
 */

/** What the failure view's buttons do. */
export interface ErrorActionHandlers {
    onRetry: () => void;
    onRetryAll: () => void;
    onCopyError: () => void;
}

/** Attribution, fallbacks, warnings and the batch list — muted, under the bar. */
export function renderResultDetails(
    box: HTMLElement,
    results: BatchItemResult[],
    openNote: (filePath: string) => void,
): void {
    box.empty();

    if (results.length > 1) {
        renderBatchList(box, results, openNote);
        return;
    }

    const item = results[0];
    if (item) {
        renderSuccessDetails(box, item.result, openNote);
    }
}

/**
 * The failure view: partial successes (still clickable), the error, and the
 * retry / copy buttons. Returns the Copy button so the caller can flash it.
 */
export function renderErrorDetails(
    box: HTMLElement,
    results: BatchItemResult[],
    message: string,
    handlers: ErrorActionHandlers,
    openNote: (filePath: string) => void,
): HTMLButtonElement {
    box.empty();

    const failures = results.filter(item => !item.result.success);
    const someSucceeded = failures.length < results.length;

    if (someSucceeded) {
        // Partial successes stay visible — and clickable — above the failure,
        // so a batch that got halfway is never a dead end.
        renderBatchList(box, results, openNote);
    } else if (results.length > 1) {
        createDetailLine(box, `✅ 0 of ${results.length} finished before this failure.`);
    }

    createDetailLine(box, message).addClass('is-error');

    const actions = box.createDiv('ytc-error-actions');

    const retry = actions.createEl('button', { cls: 'ytc-action-btn ytc-secondary-btn' });
    setButtonContent(retry, '🔄', formatRetryLabel(failures.length));
    retry.title = 'Retry only the videos that failed — notes already created are kept';
    retry.addEventListener('click', handlers.onRetry);

    // A full re-run is only distinguishable from a retry when something
    // already succeeded; otherwise the two buttons would do the same thing.
    if (someSucceeded) {
        const retryAll = actions.createEl('button', { cls: 'ytc-action-btn ytc-secondary-btn' });
        setButtonContent(retryAll, '🔁', 'Retry all');
        retryAll.title = 'Re-run every video, including the ones that already saved';
        retryAll.addEventListener('click', handlers.onRetryAll);
    }

    const copyError = actions.createEl('button', { cls: 'ytc-action-btn ytc-secondary-btn' });
    setButtonContent(copyError, '📋', 'Copy error');
    copyError.title = 'Copy the error message';
    copyError.addEventListener('click', handlers.onCopyError);
    return copyError;
}

function renderBatchList(box: HTMLElement, results: BatchItemResult[], openNote: (filePath: string) => void): void {
    renderBatchSummary(box, summarizeBatch(results));
    const list = box.createDiv('ytc-batch-list');
    results.forEach((item, index) => renderBatchRow(list, item, index, openNote));
}

function renderBatchSummary(parent: HTMLElement, summary: BatchSummary): void {
    const line = parent.createDiv('ytc-batch-summary');
    line.textContent = formatBatchSummary(summary);
}

function renderBatchRow(
    parent: HTMLElement,
    item: BatchItemResult,
    index: number,
    openNote: (filePath: string) => void,
): void {
    const row = parent.createDiv('ytc-batch-row');

    const result = item.result;
    const icon = !result.success ? '❌' : result.duplicateOfPath ? '⚠️' : '✅';
    const label = row.createSpan('ytc-batch-row-index');
    label.textContent = `${index + 1}. ${icon}`;

    renderRowOutcome(row, item, openNote);

    if (result.duplicateOfPath) {
        const dup = row.createSpan('ytc-muted');
        dup.appendText(' · 📑 earlier note: ');
        createNoteLink(row, result.duplicateOfPath, openNote, noteNameFromPath(result.duplicateOfPath));
    }

    result.warnings?.forEach(warning => createDetailLine(parent, `⚠️ ${warning}`));
}

/** The middle of a batch row: the note link + attribution, a bare "created", or the failure. */
function renderRowOutcome(row: HTMLElement, item: BatchItemResult, openNote: (filePath: string) => void): void {
    const result = item.result;
    if (result.success && result.filePath) {
        createNoteLink(row, result.filePath, openNote);
        const attribution = formatAttribution(result);
        if (attribution) {
            const meta = row.createSpan('ytc-muted');
            meta.textContent = `· 🧠 ${attribution}`;
        }
    } else if (result.success) {
        const fallback = row.createSpan();
        fallback.textContent = 'Note created';
    } else {
        const failure = row.createSpan('ytc-muted');
        failure.textContent = `${item.url} — ${result.error ?? 'Processing failed'}`;
    }
}

function renderSuccessDetails(
    parent: HTMLElement,
    result: ProcessingResult,
    openNote: (filePath: string) => void,
): void {
    const details = parent.createDiv('ytc-result-details');

    const attribution = formatAttribution(result);
    if (attribution) {
        createDetailLine(details, `🧠 Generated with ${attribution}`);
    }

    if (result.failedProviders && result.failedProviders.length > 0) {
        createDetailLine(details, `↩️ Fell back from: ${result.failedProviders.join(', ')}`);
    }

    if (result.transcriptTruncated) {
        createDetailLine(details, '✂️ Transcript was truncated to fit the prompt budget');
    }

    result.warnings?.forEach(warning => createDetailLine(details, `⚠️ ${warning}`));

    if (result.duplicateOfPath) {
        const line = createDetailLine(details, '📑 Already processed before — new note created anyway');
        line.appendText(' ');
        createNoteLink(line, result.duplicateOfPath, openNote, noteNameFromPath(result.duplicateOfPath));
    }
}

function createDetailLine(parent: HTMLElement, text: string): HTMLDivElement {
    const line = parent.createDiv('ytc-detail-line');
    line.textContent = text;
    return line;
}

/** Clickable link to a note in the vault (opened through the `openNote` callback). */
function createNoteLink(
    parent: HTMLElement,
    filePath: string,
    openNote: (filePath: string) => void,
    label?: string,
): void {
    const link = parent.createEl('a', { cls: 'ytc-note-link', text: label ?? noteNameFromPath(filePath) });
    link.setAttribute('role', 'button');
    link.setAttribute('tabindex', '0');
    link.title = filePath;
    const open = () => openNote(filePath);
    link.addEventListener('click', open);
    link.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            open();
        }
    });
}
