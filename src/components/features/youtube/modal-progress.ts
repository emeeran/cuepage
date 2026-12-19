import { BatchItemResult } from '../../../types';
import { ErrorActionHandlers, renderErrorDetails, renderResultDetails } from './modal-results';
import { PROGRESS_STEPS } from './youtube-modal-utils';

type StepState = 'pending' | 'active' | 'done' | 'failed';

/** The progress block: status text, elapsed timer, stage checklist, bar and the result box. */
export class ProgressSection {
    private container?: HTMLDivElement;
    private bar?: HTMLDivElement;
    private barTrack?: HTMLDivElement;
    private text?: HTMLDivElement;
    private timerEl?: HTMLSpanElement;
    private timerInterval?: number;
    private resultBox?: HTMLDivElement;
    private stageEls: HTMLElement[] = [];

    render(parent: HTMLElement): void {
        this.container = parent.createDiv('ytc-progress-container');
        this.container.setAttribute('role', 'region');
        this.container.setAttribute('aria-label', 'Processing progress');
        this.container.setAttribute('aria-live', 'polite');

        const infoRow = this.container.createDiv('ytc-progress-info-row');

        this.text = infoRow.createDiv('ytc-progress-text');
        this.text.id = 'progress-text';
        this.text.textContent = 'Processing...';

        this.timerEl = infoRow.createSpan('ytc-progress-timer');
        this.timerEl.textContent = '0.0s';

        this.renderStageChecklist(this.container);

        const track = this.container.createDiv('ytc-progress-bar-track');
        track.setAttribute('role', 'progressbar');
        track.setAttribute('aria-valuemin', '0');
        track.setAttribute('aria-valuemax', '100');
        track.setAttribute('aria-labelledby', 'progress-text');
        this.barTrack = track;
        this.bar = track.createDiv('ytc-progress-bar-fill');

        this.resultBox = this.container.createDiv('ytc-progress-result');
    }

    setVisible(visible: boolean): void {
        this.container?.classList.toggle('is-visible', visible);
    }

    setText(text: string): void {
        if (this.text) this.text.textContent = text;
    }

    clearResults(): void {
        this.resultBox?.empty();
    }

    showSuccess(results: BatchItemResult[], openNote: (filePath: string) => void): void {
        if (this.resultBox) renderResultDetails(this.resultBox, results, openNote);
    }

    /** Render the failure view; returns its Copy button (undefined when there is no box). */
    showFailure(
        results: BatchItemResult[],
        message: string,
        handlers: ErrorActionHandlers,
        openNote: (filePath: string) => void,
    ): HTMLButtonElement | undefined {
        if (!this.resultBox) return undefined;
        return renderErrorDetails(this.resultBox, results, message, handlers, openNote);
    }

    startTimer(): void {
        this.stopTimer();
        const startTime = Date.now();
        if (this.timerEl) this.timerEl.textContent = '0.0s';

        this.timerInterval = window.setInterval(() => {
            if (this.timerEl) {
                const elapsed = (Date.now() - startTime) / 1000;
                this.timerEl.textContent = `${elapsed.toFixed(1)}s`;
            }
        }, 100);
    }

    stopTimer(): void {
        if (this.timerInterval) {
            window.clearInterval(this.timerInterval);
            this.timerInterval = undefined;
        }
    }

    resetStages(): void {
        this.stageEls.forEach(el => this.setStepState(el, 'pending'));
    }

    /** Advance the checklist to `activeIndex`, marking earlier steps done. */
    setActiveStep(activeIndex: number): void {
        this.stageEls.forEach((el, index) => {
            if (index < activeIndex) {
                this.markDone(el);
            } else {
                this.setStepState(el, index === activeIndex ? 'active' : 'pending');
                if (index > activeIndex && el.textContent?.startsWith('✓')) {
                    el.textContent = el.textContent.replace('✓ ', '');
                }
            }
        });
    }

    markAllDone(): void {
        this.stageEls.forEach(el => this.markDone(el));
    }

    /** The step that was running is where a failed run stopped. */
    failActiveStep(): void {
        this.stageEls
            .filter(el => el.getAttribute('data-state') === 'active')
            .forEach(el => this.setStepState(el, 'failed'));
    }

    /**
     * Stage-driven bar: it advances as stages complete. A numeric `percent` is
     * only used when the pipeline actually knows one — never invented here.
     */
    setBar(stepIndex: number, percent?: number): void {
        if (!this.bar) return;

        const known = typeof percent === 'number' && percent >= 0;
        const width = known ? Math.min(100, percent) : (stepIndex / PROGRESS_STEPS.length) * 100;
        // The fill reads its width from this variable; a plain inline `width`
        // would lose to the stylesheet's `width: … !important`.
        this.bar.style.setProperty('--ytc-progress', `${width}%`);

        if (!this.barTrack) return;
        if (known) {
            this.barTrack.setAttribute('aria-valuenow', String(Math.round(percent)));
        } else {
            this.barTrack.removeAttribute('aria-valuenow');
        }
    }

    /** '📡 Metadata → 📝 Transcript → 🧠 AI → 💾 Save' checklist, advanced by onProgress. */
    private renderStageChecklist(parent: HTMLElement): void {
        const list = parent.createDiv('ytc-progress-stages');

        this.stageEls = PROGRESS_STEPS.map(step => {
            const el = list.createSpan('ytc-progress-stage');
            el.setAttribute('data-step', step.key);
            el.textContent = `${step.icon} ${step.label}`;
            this.setStepState(el, 'pending');
            return el;
        });
    }

    private markDone(el: HTMLElement): void {
        this.setStepState(el, 'done');
        if (!el.textContent?.startsWith('✓')) el.textContent = `✓ ${el.textContent ?? ''}`;
    }

    /** `.ytc-progress-stage[data-state=…]` in styles.css renders each state. */
    private setStepState(el: HTMLElement, state: StepState): void {
        el.setAttribute('data-state', state);
    }
}
