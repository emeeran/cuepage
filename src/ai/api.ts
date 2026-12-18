/**
 * API endpoints, model defaults, and curated model lists per provider.
 *
 * Design principles:
 * - Default models are the best available for note generation (quality + speed + cost)
 * - Model lists are curated, not exhaustive — only competent, tested models
 * - Models ordered by quality within each provider (best first)
 * - Free models marked with `free: true` for UI filtering
 */

export const API_ENDPOINTS = {
    /** Gemini endpoint template — model name injected dynamically */
    GEMINI_BASE: 'https://generativelanguage.googleapis.com/v1beta/models',
    GROQ: 'https://api.groq.com/openai/v1/chat/completions',
    HUGGINGFACE: 'https://router.huggingface.co/hf-inference/models',
    OPENROUTER: 'https://openrouter.ai/api/v1/chat/completions',
    YOUTUBE_OEMBED: 'https://www.youtube.com/oembed',
} as const;

/**
 * Optimal default model per provider.
 * These are chosen for the best balance of quality, speed, and cost for note generation.
 *
 * Verified against each provider's live catalog / deprecations page on 2026-12-17.
 * Providers retire IDs often; when one starts failing, check the provider's deprecations
 * page and update this table plus PROVIDER_MODEL_OPTIONS below.
 */
export const AI_MODELS = {
    // Google's own replacement for gemini-2.5-flash (shut down 2026-12-01).
    GEMINI: 'gemini-3.5-flash-lite',
    // llama-3.3-70b-versatile was shut down 2026-08-16; this is Groq's named replacement.
    GROQ: 'openai/gpt-oss-120b',
    HUGGINGFACE: 'Qwen/Qwen3-8B',
    OPENROUTER: 'google/gemini-3.5-flash',
    OLLAMA_CLOUD: 'deepseek-v4.1-flash',
    OLLAMA_LOCAL: 'qwen3:14b',
} as const;

export type ProviderModelEntry = {
    name: string;
    supportsAudioVideo?: boolean;
    free?: boolean;
};

/**
 * Curated model lists per provider.
 * Ordered by quality (best models first). Only includes competent, tested models.
 * Removed bloat — no deprecated, redundant, or rarely-used models.
 */
export const PROVIDER_MODEL_OPTIONS: Record<string, ProviderModelEntry[]> = {
    'Google Gemini': [
        // Every Gemini entry accepts the YouTube URL as a native video part (fileData).
        // Gemini 3.5 Flash-Lite — Google's recommended default for new projects (RECOMMENDED)
        { name: 'gemini-3.5-flash-lite', supportsAudioVideo: true },

        // Higher-quality Flash tiers
        { name: 'gemini-3.8-flash', supportsAudioVideo: true },
        { name: 'gemini-3.6-flash', supportsAudioVideo: true },

        // Lighter / cheaper
        { name: 'gemini-3.1-flash-lite', supportsAudioVideo: true },
        { name: 'gemini-2.5-flash-lite', supportsAudioVideo: true },
    ],

    Groq: [
        // GPT-OSS — Groq's production text models (RECOMMENDED)
        { name: 'openai/gpt-oss-120b' },
        { name: 'openai/gpt-oss-20b' },
    ],

    Ollama: [
        // Qwen 3 — Best local models (RECOMMENDED)
        { name: 'qwen3:32b' },
        { name: 'qwen3:14b' },
        { name: 'qwen3:8b' },
        { name: 'qwen3-coder:32b' },
        { name: 'qwen3-coder:480b-cloud' },

        // DeepSeek v3.2 — Latest reasoning
        { name: 'deepseek-v3.2' },
        { name: 'deepseek-v3.2:70b' },
        { name: 'deepseek-v3.2:32b' },
        { name: 'deepseek-v3.2:coder' },

        // DeepSeek R1 — Reasoning
        { name: 'deepseek-r1:70b' },
        { name: 'deepseek-r1:32b' },
        { name: 'deepseek-r1:14b' },
        { name: 'deepseek-r1-distill-llama-70b' },

        // Llama 3.2 — Latest Meta
        { name: 'llama3.2' },
        { name: 'llama3.2:3b' },
        { name: 'llama3.2-vision' },
        { name: 'llama3.2-vision:90b' },
        { name: 'llama3.2-vision:11b' },

        // Llama 3.1
        { name: 'llama3.1:70b' },
        { name: 'llama3.1:8b' },

        // Qwen 2.5
        { name: 'qwen2.5:72b' },
        { name: 'qwen2.5:32b' },
        { name: 'qwen2.5:14b' },
        { name: 'qwen2.5-coder:32b' },
        { name: 'qwen2-vl' },

        // Gemma
        { name: 'gemma2:27b' },
        { name: 'gemma2:9b' },

        // Multimodal Vision
        { name: 'llava-llama3' },
        { name: 'minicpm-v:2.6' },
        { name: 'moondream' },

        // Code
        { name: 'codellama:34b' },
        { name: 'starcoder2:15b' },

        // Misc
        { name: 'mistral:7b' },
        { name: 'mixtral:8x7b' },
        { name: 'phi3:14b' },
        { name: 'command-r' },
    ],

    'Ollama Cloud': [
        // DeepSeek v4.1 Flash — Best on cloud (RECOMMENDED)
        { name: 'deepseek-v4.1-flash' },

        // GPT-OSS
        { name: 'gpt-oss:120b' },
        { name: 'gpt-oss:20b' },

        // Other strong cloud models
        { name: 'kimi-k3' },
        { name: 'glm-5.4' },
        { name: 'mistral-large-4' },
        { name: 'gemma4:31b' },
    ],

    'Hugging Face': [
        // Qwen 3 — Best free inference (RECOMMENDED)
        { name: 'Qwen/Qwen3-8B' },
        { name: 'Qwen/Qwen3-4B-Instruct-2507' },

        // Llama 3.2 — Fast and capable
        { name: 'meta-llama/Llama-3.2-3B-Instruct' },
        { name: 'meta-llama/Llama-3.2-1B-Instruct' },

        // Qwen 2.5
        { name: 'Qwen/Qwen2.5-7B-Instruct' },

        // Vision-Language Models
        { name: 'Qwen/Qwen2-VL-7B-Instruct', supportsAudioVideo: true },
        { name: 'meta-llama/Llama-3.2-11B-Vision-Instruct', supportsAudioVideo: true },
        { name: 'microsoft/Phi-3.5-vision-instruct', supportsAudioVideo: true },
        { name: 'HuggingFaceM4/idefics2-8b', supportsAudioVideo: true },

        // Reasoning
        { name: 'deepseek-ai/DeepSeek-R1-Distill-Qwen-1.5B' },

        // General
        { name: 'mistralai/Mistral-7B-Instruct-v0.2' },
    ],

    OpenRouter: [
        // Gemini Flash — Best value on OpenRouter (RECOMMENDED)
        { name: 'google/gemini-3.5-flash', supportsAudioVideo: true },
        { name: 'google/gemini-3.7-flash', supportsAudioVideo: true },
        { name: 'google/gemini-3.5-flash-lite', supportsAudioVideo: true },

        // Claude — Premium quality
        { name: 'anthropic/claude-sonnet-5', supportsAudioVideo: true },
        { name: 'anthropic/claude-haiku-5.5', supportsAudioVideo: true },

        // OpenAI
        { name: 'openai/gpt-5-mini', supportsAudioVideo: true },
        { name: 'openai/gpt-oss-120b' },

        // Open weights
        { name: 'deepseek/deepseek-chat' },
        { name: 'qwen/qwen3.6-27b' },
        { name: 'meta-llama/llama-3.3-70b-instruct' },
        { name: 'mistralai/mistral-large-2512' },

        // Free tier
        { name: 'google/gemma-4-31b-it:free', free: true },
        { name: 'z-ai/glm-5.3:free', free: true },
    ],
};

/** Provider model list URLs for dynamic fetching */
export const PROVIDER_MODEL_LIST_URLS: Record<string, string> = {
    'Google Gemini': 'https://generativelanguage.googleapis.com/v1beta/models',
    Groq: 'https://api.groq.com/openai/v1/models',
    Ollama: 'http://localhost:11434',
    'Ollama Cloud': 'https://ollama.com',
    'Hugging Face': 'https://huggingface.co/models',
    OpenRouter: 'https://openrouter.ai/api/v1/models',
};

/** Regex patterns for extracting model names from provider APIs */
export const PROVIDER_MODEL_REGEX: Record<string, RegExp> = {
    'Google Gemini': /gemini[-_.]?\d+(?:\.\d+)?(?:-[a-z0-9-]+)?/gi,
    Groq: /[a-z][-a-z0-9]+/gi,
    Ollama: /[a-zA-Z0-9]+(?:[-_:][a-zA-Z0-9]+)*/g,
    'Ollama Cloud': /[a-zA-Z0-9]+(?:[-_:][a-zA-Z0-9]+)*/g,
    'Hugging Face': /[\w-]+\/[\w-.]+/g,
    OpenRouter: /[\w-]+\/[\w-.:]+/g,
};

export const API_LIMITS = {
    MAX_TOKENS: 8192,
    TEMPERATURE: 0.5,
    DESCRIPTION_MAX_LENGTH: 1000,
    TITLE_MAX_LENGTH: 100,
} as const;

export const TIMEOUTS = {
    FILE_CREATION_WAIT: 300,
    REPAINT_DELAY: 50,
} as const;
