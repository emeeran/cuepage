import { Notice } from 'obsidian';

/**
 * User-facing error notices.
 *
 * This is the display layer only. Messages are composed where the failure is
 * understood — provider HTTP failures by `describeHttpFailure`
 * (src/ai/error-utils.ts), pipeline failures in `processYouTubeVideo` — and
 * shown here verbatim. Nothing in this class re-reads or re-words a message.
 */
export class ErrorHandler {
    /** Show an error as an Obsidian notice. `context` names the operation for callers' readability. */
    static handle(error: Error, _context: string, showNotice = true): void {
        if (showNotice) {
            new Notice(`Error: ${error.message}`);
        }
    }

    /** Prefix an error with the operation that failed: "Failed to <operation>: <message>". */
    static createUserFriendlyError(error: Error, operation: string): Error {
        return new Error(`Failed to ${operation}: ${error.message}`);
    }
}
