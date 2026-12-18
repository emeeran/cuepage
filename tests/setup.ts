import 'jest-environment-jsdom';
import { installObsidianDomShims } from './__mocks__/obsidian-dom';

// Obsidian's DOM helpers (createEl, createDiv, addClass, empty, setText, …) so UI
// code — modals, the settings tab — can run under jsdom. See obsidian-dom.ts.
if (typeof window !== 'undefined') installObsidianDomShims(window);

// Global test setup
global.console = {
    ...console,
    // Suppress console.log during tests unless debugging
    log: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
};

// Mock crypto for encrypted storage
global.crypto = {
    getRandomValues: (arr: Uint8Array) => {
        for (let i = 0; i < arr.length; i++) {
            arr[i] = Math.floor(Math.random() * 256);
        }
        return arr;
    },
} as any;

// Set timezone for consistent tests
process.env.TZ = 'UTC';
