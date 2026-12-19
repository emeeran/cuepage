import { Notice } from 'obsidian';
import { DEFAULT_SETTINGS } from '../constants/defaults';
import { asyncListener } from '../dom';
import { handleError } from '../services/error-handler';
import { errorMessage, logger } from '../services/logger';
import { YouTubePluginSettings } from '../types';
import { API_KEY_FIELDS, ValidationUtils } from '../validation';
import { SettingsHost, showToast } from './shared';

/**
 * Export the settings as JSON. API keys are deliberately stripped: the
 * download is a plaintext file that easily ends up in shared folders,
 * screenshots and issue reports, so it must never carry credentials.
 */
export function exportSettings(host: SettingsHost): void {
    const exported: Record<string, unknown> = { ...(host.settings as unknown as Record<string, unknown>) };
    API_KEY_FIELDS.forEach(field => delete exported[field]);
    exported.keysExported = false;
    exported.keysNote =
        'API keys are never exported. Re-enter them in the plugin settings after importing, ' +
        'or provide them through environment variables.';

    const blob = new Blob([JSON.stringify(exported, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = createEl('a');
    a.href = url;
    a.download = `youtube-to-note-settings-${new Date().toISOString().split('T')[0]}.json`;
    a.click();
    URL.revokeObjectURL(url);
    new Notice('📤 Settings exported — API keys are not included. Add them back after importing.');
}

/**
 * Overlay an imported settings object onto the live one. Provider keys are
 * only taken from the file when it carries a non-empty value — exports never
 * do, so an import can never blank out the keys already stored in data.json.
 */
function mergeImportedSettings(
    current: YouTubePluginSettings,
    imported: Record<string, unknown>,
): YouTubePluginSettings {
    const clean = { ...imported };
    delete clean.keysExported;
    delete clean.keysNote;

    API_KEY_FIELDS.forEach(field => {
        if (!ValidationUtils.isNonEmptyString(clean[field])) {
            delete clean[field];
        }
    });

    return { ...current, ...(clean as Partial<YouTubePluginSettings>) };
}

/** Read, validate, confirm and apply one chosen settings file. */
async function importFile(host: SettingsHost, file: File): Promise<void> {
    try {
        const imported = JSON.parse(await file.text()) as unknown;
        const merged =
            imported && typeof imported === 'object'
                ? mergeImportedSettings(host.settings, imported as Record<string, unknown>)
                : host.settings;
        // Validate what will actually be stored, not the raw file: an
        // export without keys must still import into a vault that has them.
        const validation = ValidationUtils.validateSettings(merged as unknown as Record<string, unknown>);
        if (!validation.isValid) {
            showToast(`Invalid file: ${validation.errors[0] ?? 'unexpected content'}`, 'error');
            return;
        }
        const { ConfirmationModal } = await import('../components/common/confirmation-modal');
        const confirmed = await new ConfirmationModal(host.app, {
            title: 'Import',
            message: 'Overwrite current settings? Your API keys are kept unless the file provides new ones.',
        }).openAndWait();
        if (confirmed) {
            await host.commitSettings(merged);
            host.replaceSettings({ ...merged });
            host.display();
            showToast('Imported', 'success');
        }
    } catch (error) {
        logger.warn('Settings import failed', 'Settings', { error: errorMessage(error) });
        showToast('Import failed', 'error');
    }
}

/** Open a file picker and import the chosen settings JSON. */
export function importSettings(host: SettingsHost): void {
    const input = createEl('input');
    input.type = 'file';
    input.accept = 'application/json';
    input.addEventListener(
        'change',
        asyncListener(async e => {
            const file = (e.target as HTMLInputElement).files?.[0];
            if (file) await importFile(host, file);
        }, 'Settings'),
    );
    input.click();
}

/** Back to shipped defaults, keeping provider keys and the Ollama endpoint. */
export async function resetToDefaults(host: SettingsHost): Promise<void> {
    const { ConfirmationModal } = await import('../components/common/confirmation-modal');
    const confirmed = await new ConfirmationModal(host.app, {
        title: 'Reset',
        message: 'Cannot be undone.',
        isDangerous: true,
    }).openAndWait();
    if (!confirmed) return;
    // Preserved keys/endpoint; everything else back to the shipped
    // defaults — derived from DEFAULT_SETTINGS so a reset can never
    // restore a value that was never shipped.
    const apiKeys = {
        ...Object.fromEntries(API_KEY_FIELDS.map(field => [field, host.settings[field]])),
        ollamaEndpoint: host.settings.ollamaEndpoint,
    };
    host.replaceSettings({
        ...DEFAULT_SETTINGS,
        ...apiKeys,
        // Model listings are a cache, not a preference — drop them so a
        // reset also forces a fresh `listModels` per provider.
        modelOptionsCache: {},
    });
    try {
        await host.commitSettings(host.settings);
    } catch (error) {
        // The in-memory reset already happened; surface the write failure
        // instead of letting the rejection vanish.
        handleError(error as Error, 'Reset settings');
    }
    host.display();
    showToast('Reset', 'info');
}
