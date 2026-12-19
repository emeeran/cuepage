/**
 * Minimal logger: a level flag over console.debug/warn/error.
 *
 * DEBUG and INFO both go to `console.debug`, which the developer console hides
 * unless "Verbose" is on — Obsidian's guidelines ask that the console show only
 * errors (and warnings) by default.
 */

export enum LogLevel {
    DEBUG = 0,
    INFO = 1,
    WARN = 2,
    ERROR = 3,
}

let level: LogLevel = LogLevel.INFO;

export function setLogLevel(next: LogLevel): void {
    level = next;
}

export const logger = {
    debug(message: string, context?: string, data?: Record<string, unknown>): void {
        log(LogLevel.DEBUG, message, context, data);
    },
    info(message: string, context?: string, data?: Record<string, unknown>): void {
        log(LogLevel.INFO, message, context, data);
    },
    warn(message: string, context?: string, data?: Record<string, unknown>): void {
        log(LogLevel.WARN, message, context, data);
    },
    error(message: string, context?: string, data?: Record<string, unknown>): void {
        log(LogLevel.ERROR, message, context, data);
    },
};

function log(lvl: LogLevel, message: string, context?: string, data?: Record<string, unknown>): void {
    if (lvl < level) return;

    const line = `${context ? `[${context}] ` : ''}${message}${data ? ` ${stringifyLogData(data)}` : ''}`;
    switch (lvl) {
        case LogLevel.WARN:
            console.warn(line);
            break;
        case LogLevel.ERROR:
            console.error(line);
            break;
        default:
            console.debug(line);
    }
}

/**
 * JSON for the log line. A hostile payload (e.g. a live `TFile`, circular
 * via `parent.children`) must never throw past logging — callers log
 * inside error handlers where a throw would abort the very operation
 * being reported.
 */
function stringifyLogData(data: Record<string, unknown>): string {
    try {
        return JSON.stringify(data);
    } catch {
        return '<unserializable log data>';
    }
}

/** The message of anything thrown — for log data, where `catch (error)` is `unknown`. */
export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));
