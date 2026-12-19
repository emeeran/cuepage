/**
 * setTimeout bookkeeping for the URL modal. Every timer that can outlive a
 * single render is registered here so `onClose` can clear them all; otherwise
 * they would fire against a DOM that no longer exists.
 */
export class ModalTimers {
    private pending = new Set<number>();

    /** setTimeout that `clearAll` can cancel. */
    later(callback: () => void, delayMs: number): number {
        const id = window.setTimeout(() => {
            this.pending.delete(id);
            callback();
        }, delayMs);
        this.pending.add(id);
        return id;
    }

    cancelLater(id: number | undefined): void {
        if (id === undefined) return;
        window.clearTimeout(id);
        this.pending.delete(id);
    }

    clearAll(): void {
        this.pending.forEach(id => window.clearTimeout(id));
        this.pending.clear();
    }
}
