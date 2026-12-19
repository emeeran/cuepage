import type { ProcessingHistoryService } from '../services/processing-history';
import type { ServiceContainer } from '../services/service-container';
import type {
    OutputFormat,
    PerformanceMode,
    ProcessStage,
    ProcessingOptions,
    ProcessingResult,
    YouTubePluginSettings,
} from '../types';

/**
 * A single processYouTubeVideo run: the shared {@link ProcessingOptions}
 * contract, plus the per-run knobs the modal used to pass positionally. The
 * extras are optional, so callers passing only the shared contract keep working.
 */
export interface ProcessRunOptions extends ProcessingOptions {
    performanceMode?: PerformanceMode;
    maxTokens?: number;
    temperature?: number;
    enableAutoFallback?: boolean;
}

/**
 * Thrown (internally) when a run is aborted. Caught at the top of the
 * pipeline and turned into a clean result, not an error notice.
 */
export class ProcessingCancelled extends Error {
    constructor() {
        super('Processing cancelled');
        this.name = 'ProcessingCancelled';
    }
}

/** What the pipeline reads from the plugin, captured at call time so a late-set slot is still seen. */
export interface PipelineDeps {
    settings: YouTubePluginSettings;
    serviceContainer?: ServiceContainer;
    historyService?: ProcessingHistoryService;
    isUnloading: boolean;
    /** Controllers of in-flight runs; the plugin aborts them on unload. */
    activeRunControllers: Set<AbortController>;
}

export type ProgressFn = (stage: ProcessStage, detail?: string) => void;

/** Everything the stages of one run share. */
export interface RunContext {
    deps: PipelineDeps;
    /** The canonical watch URL. */
    url: string;
    format: OutputFormat;
    options: ProcessRunOptions;
    signal: AbortSignal;
    progress: ProgressFn;
    warnings: string[];
    result: ProcessingResult;
    /** Set once a Notice already told the user why the run failed. */
    userNotified: boolean;
    /** Throws once the run has been cancelled. */
    assertLive: () => void;
}
