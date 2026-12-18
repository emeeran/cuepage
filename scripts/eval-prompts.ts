/**
 * Prompt eval: runs one fixed video through every output format against a real
 * provider and checks each note's structure (see src/templates/format-check.ts).
 *
 *   npm run eval:prompts -- --provider groq
 *   npm run eval:prompts -- --provider gemini --model gemini-flash-lite-latest --format quick-notes,article
 *   npm run eval:prompts -- --dry-run          # build the prompts only, no network
 *
 * Options:
 *   --provider <gemini|groq|openrouter|huggingface|ollama|ollama-cloud>
 *   --model <id>             provider default when omitted
 *   --format <a,b,…>         default: every format
 *   --timestamps             supply caption timings (the "timestamp links" setting)
 *   --max-tokens <n>         default 4096, the plugin's default
 *   --temperature <n>        default 0.5, the plugin's default
 *   --mode <fast|balanced|quality>
 *   --fixture <file.json>    your own { videoData, videoUrl, segments } instead of the built-in talk
 *   --out <dir>              default eval-output/<time>-<provider>
 *   --dry-run
 *
 * Keys come from the environment only — GEMINI_API_KEY, GROQ_API_KEY,
 * OPENROUTER_API_KEY, HUGGINGFACE_API_KEY, OLLAMA_API_KEY (Ollama Cloud) — never
 * from data.json. OLLAMA_ENDPOINT points local Ollama elsewhere.
 *
 * Every prompt, raw reply and assembled note is written to the output folder,
 * with report.md / report.json. Exits 1 when any note breaks its format's
 * contract, so it can gate a prompt change.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { GeminiProvider } from '../src/ai/gemini';
import { GroqProvider } from '../src/ai/groq';
import { HuggingFaceProvider } from '../src/ai/huggingface';
import { OllamaCloudProvider } from '../src/ai/ollama-cloud';
import { OllamaProvider } from '../src/ai/ollama';
import { OpenRouterProvider } from '../src/ai/openrouter';
import type { BaseAIProvider } from '../src/ai/base';
import { AIPromptService } from '../src/services/prompt-service';
import { checkNoteStructure, type NoteCheckResult } from '../src/templates/format-check';
import { FORMAT_TEMPLATES } from '../src/templates/format-templates';
import type { OutputFormat, PerformanceMode, TranscriptSegment, VideoData } from '../src/types';
import { EVAL_SEGMENTS, EVAL_VIDEO_DATA, EVAL_VIDEO_URL } from '../tests/fixtures/eval-talk';

const PROVIDERS: Record<string, { env?: string; make: (key: string, model?: string) => BaseAIProvider }> = {
    gemini: { env: 'GEMINI_API_KEY', make: (key, model) => new GeminiProvider(key, model) },
    groq: { env: 'GROQ_API_KEY', make: (key, model) => new GroqProvider(key, model) },
    openrouter: { env: 'OPENROUTER_API_KEY', make: (key, model) => new OpenRouterProvider(key, model) },
    huggingface: { env: 'HUGGINGFACE_API_KEY', make: (key, model) => new HuggingFaceProvider(key, model) },
    'ollama-cloud': { env: 'OLLAMA_API_KEY', make: (key, model) => new OllamaCloudProvider(key, model) },
    ollama: {
        make: (_key, model) => new OllamaProvider('', model, undefined, process.env.OLLAMA_ENDPOINT || undefined),
    },
};

interface Fixture {
    videoData: VideoData;
    videoUrl: string;
    segments: TranscriptSegment[];
}

interface FormatResult {
    format: OutputFormat;
    promptChars: number;
    seconds?: number;
    error?: string;
    check?: NoteCheckResult;
}

const fail = (message: string): never => {
    console.error(`eval-prompts: ${message}`);
    process.exit(2);
};

const { values: args } = parseArgs({
    options: {
        provider: { type: 'string' },
        model: { type: 'string' },
        format: { type: 'string' },
        timestamps: { type: 'boolean', default: false },
        'max-tokens': { type: 'string', default: '4096' },
        temperature: { type: 'string', default: '0.5' },
        mode: { type: 'string', default: 'balanced' },
        fixture: { type: 'string' },
        out: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
    },
});

if (args.help) {
    console.log(
        readFileSync(new URL(import.meta.url))
            .toString()
            .match(/\/\*\*([\s\S]*?)\*\//)?.[1] ?? '',
    );
    process.exit(0);
}

const allFormats = Object.keys(FORMAT_TEMPLATES) as OutputFormat[];
const formats = args.format ? (args.format.split(',').map(f => f.trim()) as OutputFormat[]) : allFormats;
const unknown = formats.filter(format => !allFormats.includes(format));
if (unknown.length) fail(`unknown format ${unknown.join(', ')} — one of: ${allFormats.join(', ')}`);

const mode = args.mode as PerformanceMode;
if (!['fast', 'balanced', 'quality'].includes(mode)) fail(`--mode must be fast, balanced or quality`);
const maxTokens = Number(args['max-tokens']);
const temperature = Number(args.temperature);
if (!Number.isFinite(maxTokens) || !Number.isFinite(temperature)) fail('--max-tokens and --temperature take numbers');

const fixture: Fixture = args.fixture
    ? (JSON.parse(readFileSync(args.fixture, 'utf8')) as Fixture)
    : { videoData: EVAL_VIDEO_DATA, videoUrl: EVAL_VIDEO_URL, segments: EVAL_SEGMENTS };
const transcript = fixture.segments.map(segment => segment.text).join(' ');

let provider: BaseAIProvider | undefined;
if (!args['dry-run']) {
    const spec = PROVIDERS[args.provider ?? ''];
    if (!spec) fail(`--provider is required: ${Object.keys(PROVIDERS).join(', ')} (or --dry-run)`);
    const key = spec!.env ? process.env[spec!.env] : '';
    if (spec!.env && !key) fail(`set ${spec!.env} in the environment`);
    provider = spec!.make(key ?? '', args.model);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const outDir = args.out ?? join('eval-output', `${stamp}-${args['dry-run'] ? 'dry-run' : args.provider}`);
mkdirSync(outDir, { recursive: true });

const promptService = new AIPromptService();
const results: FormatResult[] = [];

const main = async (): Promise<void> => {
    for (const format of formats) {
        let truncatedTo: number | undefined;
        const prompt = promptService.createAnalysisPrompt({
            videoData: fixture.videoData,
            videoUrl: fixture.videoUrl,
            format,
            transcript,
            segments: args.timestamps ? fixture.segments : undefined,
            performanceMode: mode,
            providerName: provider?.name,
            onTruncated: info => (truncatedTo = info.budget),
        });
        writeFileSync(join(outDir, `${format}.prompt.md`), prompt);
        const result: FormatResult = { format, promptChars: prompt.length };
        results.push(result);
        if (truncatedTo) console.warn(`  ${format}: transcript trimmed to ${truncatedTo} characters`);

        if (!provider) {
            console.log(`${format.padEnd(24)} prompt ${prompt.length} chars`);
            continue;
        }

        process.stdout.write(`${format.padEnd(24)} `);
        const started = Date.now();
        try {
            const raw = await provider.process(prompt, { maxTokens, temperature });
            result.seconds = (Date.now() - started) / 1000;
            writeFileSync(join(outDir, `${format}.raw.md`), raw);
            writeFileSync(
                join(outDir, `${format}.note.md`),
                promptService.processAIResponse(
                    raw,
                    provider.name,
                    provider.model,
                    format,
                    fixture.videoData,
                    fixture.videoUrl,
                    fixture.segments,
                ),
            );
            result.check = checkNoteStructure(raw, format);
            const { problems, warnings, wordCount } = result.check;
            const verdict = problems.length ? 'FAIL' : 'ok  ';
            console.log(`${verdict} ${String(wordCount).padStart(5)} words ${result.seconds.toFixed(1).padStart(6)}s`);
            for (const line of problems) console.log(`${' '.repeat(29)}✗ ${line}`);
            for (const line of warnings) console.log(`${' '.repeat(29)}! ${line}`);
        } catch (error) {
            result.error = error instanceof Error ? error.message : String(error);
            console.log(`ERROR ${result.error}`);
        }
    }

    const failed = results.filter(r => r.error || r.check?.problems.length);
    const settings = args['dry-run']
        ? 'dry run (no provider called)'
        : `${provider!.name} / ${provider!.model} · max tokens ${maxTokens} · temperature ${temperature} · ` +
          `mode ${mode} · timestamps ${args.timestamps ? 'on' : 'off'}`;

    const report = [
        `# Prompt eval — ${stamp}`,
        '',
        settings,
        `Video: ${fixture.videoData.title}`,
        '',
        '| Format | Result | Words | Seconds | Prompt chars | Notes |',
        '|---|---|---|---|---|---|',
        ...results.map(r => {
            const verdict = !provider ? '—' : r.error ? 'error' : r.check?.problems.length ? 'FAIL' : 'ok';
            const notes = r.error ?? [...(r.check?.problems ?? []), ...(r.check?.warnings ?? [])].join('; ');
            const cell = (value: string) => value.replace(/\|/g, '\\|').replace(/\n/g, ' ');
            return `| ${r.format} | ${verdict} | ${r.check?.wordCount ?? ''} | ${r.seconds?.toFixed(1) ?? ''} | ${
                r.promptChars
            } | ${cell(notes)} |`;
        }),
        '',
    ].join('\n');

    writeFileSync(join(outDir, 'report.md'), report);
    writeFileSync(join(outDir, 'report.json'), JSON.stringify({ settings, results }, null, 2));
    console.log(`\n${provider ? `${results.length - failed.length}/${results.length} passed. ` : ''}Output: ${outDir}`);
    process.exit(provider && failed.length ? 1 : 0);
};

main().catch((error: unknown) => fail(error instanceof Error ? (error.stack ?? error.message) : String(error)));
