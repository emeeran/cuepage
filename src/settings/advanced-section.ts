import { Notice, Setting } from 'obsidian';
import { DEFAULT_SETTINGS } from '../constants/defaults';
import { asyncListener } from '../dom';
import { YouTubePluginSettings } from '../types';
import { API_KEY_FIELDS } from '../validation';
import { CSS_PREFIX, SettingsHost, showToast } from './shared';

const DEFAULT_ENV_PREFIX = DEFAULT_SETTINGS.environmentPrefix;

type SettingKey = keyof YouTubePluginSettings;

interface ToggleDef {
    kind: 'toggle';
    name: string;
    desc: string;
    key: SettingKey;
    fallback: boolean;
    /** Runs after the value is stored, e.g. a follow-up nudge. */
    after?: (value: boolean) => void;
}

interface TextDef {
    kind: 'text';
    name: string;
    desc: string;
    key: SettingKey;
    placeholder: string;
    /** Shown when the stored value is nullish (or empty, when `emptyFallback`). */
    fallback: string;
    emptyFallback?: boolean;
    transform: (value: string) => string;
}

interface DropdownDef {
    kind: 'dropdown';
    name: string;
    desc: string;
    key: SettingKey;
    options: Array<[value: string, label: string]>;
}

type SettingDef = ToggleDef | TextDef | DropdownDef;

const COOKIE_BROWSERS = ['chrome', 'chromium', 'firefox', 'edge', 'brave', 'vivaldi', 'safari'];

/** Declarative rows for the Advanced section, in display order (env rows are added separately). */
const TRANSCRIPT_SETTINGS: SettingDef[] = [
    {
        kind: 'toggle',
        name: 'yt-dlp transcript fallback',
        desc: 'When YouTube refuses caption downloads, use a locally installed yt-dlp as a last resort. Desktop only.',
        key: 'enableYtDlpFallback',
        fallback: false,
    },
    {
        kind: 'text',
        name: 'yt-dlp binary',
        desc: 'Binary name (on PATH) or absolute path. Default: yt-dlp',
        key: 'ytDlpPath',
        placeholder: 'yt-dlp',
        fallback: 'yt-dlp',
        transform: v => v.trim(),
    },
    {
        kind: 'dropdown',
        name: 'yt-dlp cookies browser',
        desc: 'Reuse your browser\'s YouTube cookies for yt-dlp (must be logged in there). Avoids "429 Too Many Requests" throttling. Blank = off.',
        key: 'ytDlpCookiesFromBrowser',
        options: [
            ['', 'Off'],
            ...COOKIE_BROWSERS.map((b): [string, string] => [b, b.charAt(0).toUpperCase() + b.slice(1)]),
        ],
    },
    {
        kind: 'toggle',
        name: 'Transcribe videos without captions',
        desc: 'When captions are missing or YouTube blocks them, Gemini transcribes the video from its audio. Needs a Gemini API key; uses your Gemini quota.',
        key: 'transcribeWithoutCaptions',
        fallback: true,
    },
    {
        kind: 'toggle',
        name: 'Require a transcript',
        desc: 'Stop instead of writing a note when no transcript can be had. Off: the note is generated from the title and description only, which is mostly guesswork.',
        key: 'requireTranscript',
        fallback: true,
    },
    {
        kind: 'text',
        name: 'Transcript language',
        desc: 'Preferred caption language code (e.g. en, es, fr). Blank = auto.',
        key: 'transcriptLanguage',
        placeholder: 'auto',
        fallback: '',
        transform: v => v.trim().toLowerCase(),
    },
    {
        kind: 'toggle',
        name: 'Warn about already-processed videos',
        desc: 'Tell you when a note for this video already exists instead of duplicating it silently.',
        key: 'warnOnDuplicates',
        fallback: true,
    },
    {
        kind: 'toggle',
        name: 'Cache transcripts on disk',
        desc: 'Keep fetched transcripts inside the plugin folder so they can be reused without re-downloading them.',
        key: 'persistTranscriptCache',
        fallback: false,
    },
];

/** Render one declarative row as an Obsidian `Setting`. */
function renderSetting(host: SettingsHost, content: HTMLElement, def: SettingDef): void {
    const setting = new Setting(content).setName(def.name).setDesc(def.desc);
    const stored = host.settings[def.key];
    if (def.kind === 'toggle') {
        setting.addToggle(toggle =>
            toggle.setValue((stored as boolean | undefined) ?? def.fallback).onChange(async value => {
                await host.updateSetting(def.key, value);
                def.after?.(value);
            }),
        );
    } else if (def.kind === 'text') {
        const text = stored as string | undefined;
        const shown = typeof text !== 'string' || (def.emptyFallback && text === '') ? def.fallback : text;
        setting.addText(input =>
            input
                .setPlaceholder(def.placeholder)
                .setValue(shown)
                .onChange(async value => {
                    await host.updateSetting(def.key, def.transform(value));
                }),
        );
    } else {
        setting.addDropdown(dropdown => {
            def.options.forEach(([value, label]) => dropdown.addOption(value, label));
            dropdown.setValue((stored as string | undefined) ?? '').onChange(async value => {
                await host.updateSetting(def.key, value);
            });
        });
    }
}

/**
 * When environment-variable mode is turned on, warn if any keys are still
 * persisted in data.json — so "no secrets on disk" is achievable and visible.
 * Non-destructive: does not clear anything, just nudges toward "Clear Keys".
 */
function warnIfKeysStillOnDisk(host: SettingsHost): void {
    const stored = API_KEY_FIELDS.filter(field => Boolean(String(host.settings[field] ?? '').trim())).length;
    if (stored > 0) {
        new Notice(
            `Environment mode is on, but ${stored} API key(s) are still stored in data.json. ` +
                'Use "Clear Keys" to remove them from disk.',
        );
    }
}

/**
 * Environment-variable intake: the toggle plus the prefix it reads keys
 * from. Exposing the prefix here is what makes the "env mode without a
 * stored key" configuration reachable from the UI instead of only by
 * hand-editing data.json.
 */
function environmentSettings(host: SettingsHost): SettingDef[] {
    return [
        {
            kind: 'toggle',
            name: 'Env Variables',
            desc: '',
            key: 'useEnvironmentVariables',
            fallback: false,
            after: value => {
                if (value) warnIfKeysStillOnDisk(host);
            },
        },
        {
            kind: 'text',
            name: 'Environment variable prefix',
            desc:
                'Prefix for the environment variables keys are read from, e.g. YTC_GEMINI_API_KEY. ' +
                'Required when "Env Variables" is on.',
            key: 'environmentPrefix',
            placeholder: DEFAULT_ENV_PREFIX,
            fallback: DEFAULT_ENV_PREFIX,
            emptyFallback: true,
            transform: v => v.trim(),
        },
    ];
}

/** The destructive "Clear Keys" button, confirmed through a modal. */
function createClearKeysButton(host: SettingsHost, content: HTMLElement): void {
    const actionsDiv = content.createDiv({ cls: `${CSS_PREFIX}-compact-actions` });
    const clearBtn = actionsDiv.createEl('button', { text: '🗑️ Clear Keys', cls: 'mod-warning' });
    clearBtn.addEventListener(
        'click',
        asyncListener(async () => {
            const { ConfirmationModal } = await import('../components/common/confirmation-modal');
            const confirmed = await new ConfirmationModal(host.app, {
                title: 'Clear API keys',
                message: 'Remove every saved API key? This cannot be undone.',
                isDangerous: true,
            }).openAndWait();
            if (!confirmed) return;
            // `secureConfig` wraps a *copy* of plugin settings, so clearing it
            // only mutates that copy — the change must be handed back through
            // onSettingsChange or data.json keeps every key until restart.
            host.secureConfig.clearAllApiKeys();
            await host.commitSettings(host.settings);
            showToast('Keys cleared', 'info');
            host.display();
        }, 'Settings'),
    );
}

/** The "Advanced" section: transcript fallbacks, caching, env-var mode, Clear Keys. */
export function createAdvancedSection(host: SettingsHost, parent: HTMLElement): void {
    const content = host.createSection(parent, 'Advanced', '⚙️');
    [...TRANSCRIPT_SETTINGS, ...environmentSettings(host)].forEach(def => renderSetting(host, content, def));
    createClearKeysButton(host, content);
}
