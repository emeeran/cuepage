/**
 * Model name formatting: turns raw model IDs into human-readable display names.
 */

/** Tokens the generic formatter must keep in caps. */
const ACRONYMS = /\b(Gpt|Glm|Ai|Vl)\b/g;

/**
 * Format a raw model ID into a human-readable display name
 */
export function formatModelName(modelId: string): string {
    // Handle provider/name format (e.g., "anthropic/claude-3.5-sonnet")
    let name = modelId.includes('/') ? (modelId.split('/').pop() ?? modelId) : modelId;

    // Handle :tag format (e.g., "deepseek-r1:32b")
    name = name.replace(/:latest$/, '');
    const tagMatch = name.match(/^(.+):([a-z]+(?:-\d+b)?)$/);
    if (tagMatch) {
        return `${formatBaseName(tagMatch[1] ?? name)} ${(tagMatch[2] ?? '').replace(/-/g, ' ')}`;
    }

    return formatBaseName(name);
}

/**
 * Format base model name: capitalize, replace delimiters with spaces
 */
function formatBaseName(name: string): string {
    const formatted = name
        .replace(/[-_]/g, ' ')
        .replace(/\b\w/g, c => c.toUpperCase())
        .replace(/\s+/g, ' ')
        .trim();
    return formatted.replace(ACRONYMS, token => token.toUpperCase());
}

/**
 * Check if a model supports multimodal input (vision/audio)
 */
export function isMultimodalModel(model: string): boolean {
    const lower = model.toLowerCase();
    return ['vision', 'vl', 'multimodal', 'pixtral', 'llava', 'gemini', 'claude', 'gpt-4o', 'qwen2-vl'].some(p =>
        lower.includes(p),
    );
}

/**
 * Multimodal-aware display name (appends 👁️ for multimodal models)
 */
export function formatModelNameWithMultimodal(model: string): string {
    const name = formatModelName(model);
    return isMultimodalModel(model) ? `${name} 👁️` : name;
}
