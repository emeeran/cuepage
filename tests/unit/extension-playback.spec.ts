/**
 * Chrome extension: playback position carried in the hand-off URL.
 *
 * The real `extension/chrome-extension/content_script.js` is executed in jsdom
 * with `location`, `chrome`, and the timers swapped for fakes, then a `send`
 * message (what the toolbar button / Ctrl+Shift+Y deliver) triggers the
 * hand-off, whose `obsidian://` URL is captured from the fake `location`.
 */

import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { readFileSync } from 'fs';
import { join } from 'path';

const SCRIPT = readFileSync(join(__dirname, '../../extension/chrome-extension/content_script.js'), 'utf8');
const ID = 'dQw4w9WgXcQ';
const WATCH = `https://www.youtube.com/watch?v=${ID}`;

interface VideoState {
    currentTime: number;
    duration: number;
    paused?: boolean;
}

function addVideo(state: VideoState, wrapperHtml = '<div id="movie_player" class="html5-video-player"></div>') {
    const host = document.createElement('div');
    host.innerHTML = wrapperHtml;
    const player = host.firstElementChild as HTMLElement;
    const video = document.createElement('video');
    Object.defineProperty(video, 'currentTime', { value: state.currentTime });
    Object.defineProperty(video, 'duration', { value: state.duration });
    Object.defineProperty(video, 'paused', { value: state.paused ?? true });
    Object.defineProperty(video, 'ended', { value: false });
    player.appendChild(video);
    document.body.appendChild(host);
    return { player, video };
}

/** Run the content script on `pageUrl`, send it a `send` message, return the URL handed to Obsidian. */
function handOff(pageUrl: string): string | null {
    let handed: string | null = null;
    const fakeLocation = {
        get href() {
            return pageUrl;
        },
        set href(next: string) {
            handed = next;
        },
    };
    let onMessage: ((m: unknown) => void) | undefined;
    const fakeChrome = { runtime: { onMessage: { addListener: (fn: (m: unknown) => void) => (onMessage = fn) } } };

    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    new Function('location', 'chrome', 'setInterval', 'setTimeout', 'MutationObserver', SCRIPT)(
        fakeLocation,
        fakeChrome,
        jest.fn(),
        jest.fn(),
        undefined,
    );
    onMessage?.({ type: 'send' });

    if (handed === null) return null;
    const prefix = 'obsidian://youtube-clipper?url=';
    expect(String(handed).startsWith(prefix)).toBe(true);
    return decodeURIComponent(String(handed).slice(prefix.length));
}

describe('extension hand-off: playback position', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
    });

    it('carries the live position of a paused main player', () => {
        addVideo({ currentTime: 754.9, duration: 1800 });
        expect(handOff(WATCH)).toBe(`${WATCH}&t=754`);
    });

    it('prefers the live position over a stale t in the page URL', () => {
        addVideo({ currentTime: 754, duration: 1800 });
        expect(handOff(`${WATCH}&t=30`)).toBe(`${WATCH}&t=754`);
    });

    it('sends no t when the player is at the very start, even if the URL had one', () => {
        addVideo({ currentTime: 0.4, duration: 1800 });
        expect(handOff(`${WATCH}&t=30`)).toBe(WATCH);
    });

    it('uses the playing video when Shorts keeps preloaded neighbours in the DOM', () => {
        addVideo({ currentTime: 0, duration: 40 }, '<div class="reel"></div>');
        addVideo({ currentTime: 12.2, duration: 40, paused: false }, '<div class="reel"></div>');
        expect(handOff(`https://www.youtube.com/shorts/${ID}`)).toBe(`${WATCH}&t=12`);
    });

    it('ignores a playing hover preview', () => {
        addVideo({ currentTime: 99, duration: 300, paused: false }, '<ytd-video-preview></ytd-video-preview>');
        addVideo({ currentTime: 61, duration: 1800 });
        expect(handOff(WATCH)).toBe(`${WATCH}&t=61`);
    });

    it('falls back to the URL t while an ad is playing', () => {
        const { player } = addVideo({ currentTime: 7, duration: 15, paused: false });
        player.classList.add('ad-showing');
        expect(handOff(`${WATCH}&t=90`)).toBe(`${WATCH}&t=90`);
    });

    it('falls back to the URL t on a live stream (infinite duration)', () => {
        addVideo({ currentTime: 5000, duration: Infinity, paused: false });
        expect(handOff(`https://www.youtube.com/live/${ID}?t=120`)).toBe(`${WATCH}&t=120`);
    });

    it('falls back to the URL t before the player has loaded metadata', () => {
        addVideo({ currentTime: 0, duration: NaN });
        expect(handOff(`${WATCH}&t=1m30s`)).toBe(`${WATCH}&t=1m30s`);
    });

    it('falls back to the URL t when there is no player at all', () => {
        expect(handOff(`${WATCH}&t=45`)).toBe(`${WATCH}&t=45`);
    });

    it('hands nothing off on a non-video page', () => {
        expect(handOff('https://www.youtube.com/feed/library')).toBeNull();
    });
});
