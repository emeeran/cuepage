/**
 * Plugin-data ownership and clipboard intake in `src/main.ts`.
 *
 * data.json is shared by two writers: the plugin's settings and
 * ProcessingHistoryService. These specs pin that a settings save never writes
 * a stale copy of the history back over newer entries, and that the clipboard
 * command never falls through to `window.prompt` (unsupported in Electron).
 */

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import type { PluginManifest } from 'obsidian';
import YoutubeClipperPlugin from '../../src/main';
import { PROCESSING_HISTORY_KEY, ProcessingHistoryService } from '../../src/services/processing-history';
import { logger } from '../../src/services/logger';

const manifest = {
    id: 'youtube-to-note',
    name: 'YouTube to Note',
    author: 'Test Author',
    version: '2.0.0',
    minAppVersion: '1.4.0',
    description: 'Turn a YouTube video into a note',
    isDesktopOnly: false,
    dir: '.obsidian/plugins/youtube-to-note',
} as PluginManifest;

/** Private members these specs drive directly (onload wires real services). */
interface PluginInternals {
    loadSettings(): Promise<void>;
    saveSettings(): Promise<void>;
    handleClipboardUrl(): Promise<void>;
    safeShowUrlModal(initialUrl?: string): Promise<void>;
    _settings: Record<string, unknown>;
    urlHandler?: { handleClipboardUrl(): Promise<boolean> };
    setData(data: Record<string, unknown>): void;
    loadData(): Promise<Record<string, unknown> | null>;
}

function makePlugin(): YoutubeClipperPlugin & PluginInternals {
    return new YoutubeClipperPlugin({} as never, manifest) as unknown as YoutubeClipperPlugin & PluginInternals;
}

const entry = (videoId: string) => ({
    videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    title: `Video ${videoId}`,
    filePath: `YouTube/${videoId}.md`,
    format: 'executive-summary',
});

describe('settings vs. processing history in data.json', () => {
    describe('when history cannot be read', () => {
        /** A plugin whose first `n` reads of data.json fail. */
        function flakyPlugin(failures: number, data: Record<string, unknown>) {
            const plugin = makePlugin();
            plugin.setData(data);
            const read = plugin.loadData.bind(plugin);
            let left = failures;
            plugin.loadData = async () => {
                if (left-- > 0) throw new Error('disk read failed');
                return read();
            };
            return plugin;
        }
        const historyOnDisk = async (plugin: PluginInternals) =>
            ((await plugin.loadData())?.[PROCESSING_HISTORY_KEY] as Array<{ videoId: string }>).map(e => e.videoId);

        let error: ReturnType<typeof jest.spyOn>;
        beforeEach(() => {
            error = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
        });
        afterEach(() => error.mockRestore());

        it('logs the failure instead of silently starting empty', async () => {
            const history = new ProcessingHistoryService(flakyPlugin(1, {}) as never);
            await history.loadAsync().catch(() => undefined);

            expect(error).toHaveBeenCalledWith(
                'Could not load processing history — will retry before the next write',
                'ProcessingHistory',
                { error: 'disk read failed' },
            );
        });

        it('retries the read on the next write, so earlier history is kept and visible', async () => {
            const plugin = flakyPlugin(1, { [PROCESSING_HISTORY_KEY]: [entry('a'), entry('b')] });
            const history = new ProcessingHistoryService(plugin as never);
            await history.loadAsync();
            expect(history.getAll()).toEqual([]); // the first read failed

            await history.add(entry('new'));

            expect(await historyOnDisk(plugin)).toEqual(['new', 'a', 'b']);
            expect(history.hasBeenProcessed('a')).toBe(true);
        });

        it('never overwrites the file with a partial list, even if every load keeps failing', async () => {
            // Constructor load + add()'s retry both fail; only the save's own read succeeds.
            const plugin = flakyPlugin(2, { [PROCESSING_HISTORY_KEY]: [entry('a'), entry('b')] });
            const history = new ProcessingHistoryService(plugin as never);
            await history.loadAsync(); // read 1 fails; add() retries (read 2 fails); save's read succeeds

            await history.add(entry('new'));

            expect(await historyOnDisk(plugin)).toEqual(['new', 'a', 'b']);
        });

        it('lets a re-processed video replace its old entry when merging', async () => {
            const plugin = flakyPlugin(2, { [PROCESSING_HISTORY_KEY]: [entry('a'), entry('b')] });
            const history = new ProcessingHistoryService(plugin as never);
            await history.loadAsync(); // read 1 fails; add() retries (read 2 fails); save's read succeeds

            await history.add({ ...entry('b'), title: 'Video b, again' });

            const stored = (await plugin.loadData())?.[PROCESSING_HISTORY_KEY] as Array<{ title: string }>;
            expect(stored.map(e => e.title)).toEqual(['Video b, again', 'Video a']);
        });

        it('still clears everything when the user clears history', async () => {
            const plugin = flakyPlugin(1, { [PROCESSING_HISTORY_KEY]: [entry('a')] });
            const history = new ProcessingHistoryService(plugin as never);

            await history.clear();

            expect(await historyOnDisk(plugin)).toEqual([]);
        });
    });

    it('keeps the history key out of the in-memory settings', async () => {
        const plugin = makePlugin();
        plugin.setData({ outputPath: 'Notes', [PROCESSING_HISTORY_KEY]: [entry('old')] });

        await plugin.loadSettings();

        expect(plugin._settings.outputPath).toBe('Notes');
        expect(plugin._settings).not.toHaveProperty(PROCESSING_HISTORY_KEY);
    });

    it('does not erase history written after settings were loaded', async () => {
        const plugin = makePlugin();
        plugin.setData({ outputPath: 'Notes', [PROCESSING_HISTORY_KEY]: [entry('old')] });
        await plugin.loadSettings();

        // A run finishes and records history after load…
        const history = new ProcessingHistoryService(plugin as never);
        await history.add(entry('new'));

        // …then any settings change is saved (e.g. the modal persisting a model).
        plugin._settings.outputPath = 'Elsewhere';
        await plugin.saveSettings();

        const data = await plugin.loadData();
        expect(data?.outputPath).toBe('Elsewhere');
        const ids = (data?.[PROCESSING_HISTORY_KEY] as Array<{ videoId: string }>).map(e => e.videoId);
        expect(ids).toEqual(expect.arrayContaining(['old', 'new']));
    });

    it('removes the legacy API-key metadata older versions left in localStorage', async () => {
        localStorage.setItem('ytc_api_keys_meta', '{"geminiApiKey":{"lastModified":1}}');
        const plugin = makePlugin();

        await plugin.loadSettings();

        expect(localStorage.getItem('ytc_api_keys_meta')).toBeNull();
    });

    it('writes no history key when there is none on disk', async () => {
        const plugin = makePlugin();
        await plugin.loadSettings();
        await plugin.saveSettings();

        expect(await plugin.loadData()).not.toHaveProperty(PROCESSING_HISTORY_KEY);
    });
});

describe('clipboard command', () => {
    let promptSpy: jest.SpiedFunction<typeof window.prompt>;

    beforeEach(() => {
        promptSpy = jest.spyOn(window, 'prompt').mockReturnValue(null);
    });

    afterEach(() => {
        promptSpy.mockRestore();
    });

    function wire(found: boolean) {
        const plugin = makePlugin();
        const showModal = jest.fn(async (_url?: string) => undefined);
        plugin.urlHandler = { handleClipboardUrl: jest.fn(async () => found) };
        plugin.safeShowUrlModal = showModal;
        return { plugin, showModal };
    }

    it('does not prompt or open a second modal when the clipboard held a URL', async () => {
        const { plugin, showModal } = wire(true);

        await plugin.handleClipboardUrl();

        expect(promptSpy).not.toHaveBeenCalled();
        expect(showModal).not.toHaveBeenCalled(); // the handler already dispatched it
    });

    it('opens the modal empty for manual entry instead of calling window.prompt', async () => {
        const { plugin, showModal } = wire(false);

        await plugin.handleClipboardUrl();

        expect(promptSpy).not.toHaveBeenCalled();
        expect(showModal).toHaveBeenCalledWith();
    });
});
