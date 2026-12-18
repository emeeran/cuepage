// Runner for scripts/eval-prompts.ts: bundles it with esbuild (already a dev
// dependency — no ts-node/tsx needed) and runs the bundle with the same arguments.
import esbuild from 'esbuild';
import { mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const outfile = 'node_modules/.cache/eval-prompts/eval-prompts.mjs';
mkdirSync('node_modules/.cache/eval-prompts', { recursive: true });

await esbuild.build({
    entryPoints: ['scripts/eval-prompts.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    outfile,
    logLevel: 'warning',
});

await import(pathToFileURL(outfile).href);
