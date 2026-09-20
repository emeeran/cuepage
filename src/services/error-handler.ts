import { Notice } from 'obsidian';
import { logger } from './logger';

/**
 * Log an error and surface it to the user. Provider-facing error formatting
 * lives in `src/ai/error-utils.ts` — this only decides what the user sees.
 */
export function handleError(error: Error, context: string): void {
    logger.warn(`${context}: ${error.message}`, 'ErrorHandler');
    new Notice(`Error: ${error.message}`);
}
