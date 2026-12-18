/**
 * API endpoints, model defaults, and curated model lists per provider.
 *
 * Design principles:
 * - Default models are the best available for note generation (quality + speed + cost)
 * - Model lists are curated, not exhaustive — only competent, tested models
 * - Models ordered by quality within each provider (best first)
 */

export const API_ENDPOINTS = {
    /** Gemini endpoint template — model name injected dynamically */
    GEMINI_BASE: 'https://generativelanguage.googleapis.com/v1beta/models',
    GROQ: 'https://api.groq.com/openai/v1/chat/completions',
    // HF's OpenAI-compatible router — hf-inference itself no longer serves
    // text-generation models, so the per-model `/hf-inference/models/<id>`
    // path is chat-dead. The router routes to whichever provider is live.
    HUGGINGFACE: 'https://router.huggingface.co/v1/chat/completions',
    OPENROUTER: 'https://openrouter.ai/api/v1/chat/completions',
    YOUTUBE_OEMBED: 'https://www.youtube.com/oembed',
} as const;

/**
 * Optimal default model per provider.
 * These are chosen for the best balance of quality, speed, and cost for note generation.
 *
 * Verified against each provider's live catalog / deprecations page on 2026-12-17.
 * Providers retire IDs often (Groq retired its whole llama-3.x lineup, hf-inference
 * dropped chat entirely): when a default starts failing with a model error, check the
 * provider's deprecations page and update this table plus PROVIDER_MODEL_OPTIONS below.
 */
export const AI_MODELS = {
    // Auto-tracks Google's newest Flash-Lite, so retirements of numbered IDs never break it.
    GEMINI: 'gemini-flash-lite-latest',
    // llama-3.3-70b-versatile was shut down 2026-08-16; this is Groq's named replacement.
    GROQ: 'openai/gpt-oss-120b',
    HUGGINGFACE: 'Qwen/Qwen3.8-27B',
    OPENROUTER: 'google/gemini-3.5-flash',
    OLLAMA_CLOUD: 'deepseek-v4.1-flash',
    OLLAMA_LOCAL: 'qwen3:14b',
} as const;

export type ProviderModelEntry = {
    name: string;
    supportsAudioVideo?: boolean;
};

/**
 * Curated model lists per provider.
 * Ordered by quality (best models first). Only includes competent, tested models.
 * Removed bloat — no deprecated, redundant, or rarely-used models.
 */
export const PROVIDER_MODEL_OPTIONS: Record<string, ProviderModelEntry[]> = {
    'Google Gemini': [
        // Every Gemini entry accepts the YouTube URL as a native video part (fileData).
        // The two aliases auto-track the newest of each tier and also match the
        // video-capability regex in GeminiProvider (ids starting "gemini-flash" do;
        // "gemini-3.x" do not, which is why they are listed here explicitly).
        { name: 'gemini-flash-lite-latest', supportsAudioVideo: true },
        { name: 'gemini-flash-latest', supportsAudioVideo: true },
        { name: 'gemini-3.8-flash-lite', supportsAudioVideo: true },
        { name: 'gemini-3.8-flash', supportsAudioVideo: true },
        { name: 'gemini-3.7-flash', supportsAudioVideo: true },
        { name: 'gemini-3.6-flash', supportsAudioVideo: true },
        { name: 'gemini-3.5-flash-lite', supportsAudioVideo: true },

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
        // Qwen 3 — Best local models. `latest` first: it is also the code-level
        // default (AI_MODELS.OLLAMA_LOCAL), so the dropdown and the fallback agree.
        { name: 'qwen3:latest' },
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

        // Llama 3.2 / 3.1 — Latest Meta
        { name: 'llama3.2' },
        { name: 'llama3.2-vision' },
        { name: 'llama3.2-vision:90b' },
        { name: 'llama3.1:70b' },
        { name: 'llama3.1:8b' },

        // Multimodal Vision
        { name: 'llava-llama3' },
        { name: 'minicpm-v:2.6' },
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
        // Models served live by the HF router (verified against /v1/models).
        // hf-inference no longer hosts chat models; the router forwards each
        // request to a partner provider that has the model deployed.

        // Qwen 3.8 — Verified end-to-end via the router (RECOMMENDED)
        { name: 'Qwen/Qwen3.8-27B' },

        // OpenAI open-weights
        { name: 'openai/gpt-oss-120b' },
        { name: 'openai/gpt-oss-20b' },

        // GLM — Fast, strong general chat
        { name: 'zai-org/GLM-5.3-Flash' },

        // Gemma
        { name: 'google/gemma-4-31B-it' },

        // Smaller / cheaper
        { name: 'Qwen/Qwen3.5-9B' },
        { name: 'meta-llama/Llama-3.1-8B-Instruct' },
        { name: 'ibm-granite/granite-4.2-3b' },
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
        { name: 'google/gemma-4-31b-it:free' },
        { name: 'z-ai/glm-5.3:free' },
    ],
};

export const TIMEOUTS = {
    FILE_CREATION_WAIT: 300,
    REPAINT_DELAY: 50,
} as const;
