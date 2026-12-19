/**
 * Unit tests for the localStorage-backed preference store — most importantly
 * the legacy format-name migration map: a format rename that forgets the map
 * silently resets every user's default format.
 */

import { describe, it, expect, beforeEach } from '@jest/globals';
import { UserPreferencesService } from '../../../src/services/user-preferences-service';
import { MockApp } from '../../__mocks__/obsidian';

/** Preferences live in the vault's slice of localStorage: `<appId>-<key>`. */
const KEY = 'test-vault-yt-clipper-user-preferences';

describe('UserPreferencesService', () => {
    beforeEach(() => {
        localStorage.removeItem(KEY);
        UserPreferencesService.useStorage(new MockApp() as never);
    });

    it('migrates every legacy format name to its modern equivalent', () => {
        localStorage.setItem(
            KEY,
            JSON.stringify({
                formatUsage: {
                    brief: 3,
                    'concise-summary': 2,
                    'detailed-guide': 1,
                    '3c-concept': 4,
                    transcript: 1,
                    custom: 1,
                },
            }),
        );

        const prefs = UserPreferencesService.loadPreferences();
        expect(prefs.formatUsage).toEqual({
            'executive-summary': 6, // brief + concise-summary + custom
            'technical-analysis': 1, // detailed-guide
            '3c-accelerated-learning': 4, // 3c-concept
            'complete-transcription': 1, // transcript
        });
    });

    it('migrates a legacy lastFormat on read', () => {
        localStorage.setItem(KEY, JSON.stringify({ lastFormat: 'executive-briefing' }));

        expect(UserPreferencesService.getPreference('lastFormat')).toBe('executive-summary');
    });

    it('tracks usage counts through updateLastUsed', () => {
        UserPreferencesService.updateLastUsed({ format: 'article', provider: 'Groq' });
        UserPreferencesService.updateLastUsed({ format: 'article', provider: 'Groq' });
        UserPreferencesService.updateLastUsed({ format: 'article', provider: 'Google Gemini' });

        const prefs = UserPreferencesService.loadPreferences();
        expect(prefs.formatUsage?.article).toBe(3);
        expect(prefs.providerUsage?.Groq).toBe(2);
        expect(prefs.lastProvider).toBe('Google Gemini');
        expect(prefs.lastFormat).toBe('article');
    });

    it('derives smart defaults from the most-used provider', () => {
        UserPreferencesService.updateLastUsed({ provider: 'Groq' });
        UserPreferencesService.updateLastUsed({ provider: 'Groq' });
        UserPreferencesService.updateLastUsed({ provider: 'Google Gemini' });

        expect(UserPreferencesService.getSmartDefaultProvider()).toBe('Groq');
    });

    it('prefers an explicitly chosen provider over the usage counter', () => {
        UserPreferencesService.updateLastUsed({ provider: 'Groq' });
        UserPreferencesService.setPreference('preferredProvider', 'Google Gemini');

        expect(UserPreferencesService.getSmartDefaultProvider()).toBe('Google Gemini');
    });

    it('returns the stored performance settings with sensible fallbacks', () => {
        expect(UserPreferencesService.getSmartDefaultPerformanceSettings()).toEqual({
            mode: 'balanced',
            parallel: false,
            multimodal: true,
            autoFallback: true,
        });
    });

    it('keeps preferences per vault', () => {
        const vaultA = new MockApp();
        const vaultB = Object.assign(new MockApp(), { appId: 'other-vault' });

        UserPreferencesService.useStorage(vaultA as never);
        UserPreferencesService.setPreference('modalTheme', 'grey');
        UserPreferencesService.useStorage(vaultB as never);

        expect(UserPreferencesService.getPreference('modalTheme')).toBeUndefined();
        UserPreferencesService.useStorage(vaultA as never);
        expect(UserPreferencesService.getPreference('modalTheme')).toBe('grey');
        localStorage.removeItem('other-vault-yt-clipper-user-preferences');
    });
});
