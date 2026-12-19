// ESLint flat config (ESLint 10 + typescript-eslint 8).
//
// Formatting is owned by Prettier (.prettierrc): quotes, semicolons, trailing
// commas, spacing, line endings and the 120-column width are all enforced
// there, so no formatting rules live here — ESLint deprecated its own in v8.53
// and a second formatter would only disagree with the first. This file is for
// correctness and code-health rules.
//
// The base is eslint-plugin-obsidianmd's recommended config: the same rules the
// community-plugin directory's automated review runs, so `npm run lint` (run
// from the root, so manifest.json and package.json are checked too) catches what
// would block a release. The project's own rules are layered on top.

import { defineConfig, globalIgnores } from 'eslint/config';
import obsidianmd from 'eslint-plugin-obsidianmd';

export default defineConfig([
    globalIgnores([
        'node_modules/',
        'dist/',
        'build/',
        'coverage/',
        'cache/',
        'local/',
        'media/',
        'trash2review/',
        'main.js',
        'tests/',
        'extension/',
        'scripts/',
        'esbuild.config.mjs',
        'version-bump.mjs',
        'jest.config.js',
    ]),

    ...obsidianmd.configs.recommended,

    {
        languageOptions: {
            parserOptions: {
                projectService: { allowDefaultProject: ['eslint.config.mjs'] },
                tsconfigRootDir: import.meta.dirname,
            },
        },
    },

    {
        files: ['src/**/*.ts'],
        rules: {
            // TypeScript
            '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
            '@typescript-eslint/explicit-function-return-type': 'off',
            '@typescript-eslint/no-explicit-any': 'warn',
            '@typescript-eslint/no-non-null-assertion': 'warn',
            '@typescript-eslint/prefer-nullish-coalescing': 'error',
            '@typescript-eslint/prefer-optional-chain': 'error',
            '@typescript-eslint/no-unnecessary-type-assertion': 'error',
            '@typescript-eslint/no-floating-promises': 'error',
            '@typescript-eslint/await-thenable': 'error',

            // JavaScript
            'no-console': ['warn', { allow: ['debug', 'warn', 'error'] }],
            'no-debugger': 'error',
            'no-alert': 'warn',
            'no-eval': 'error',
            'no-implied-eval': 'error',
            'no-new-func': 'error',
            'no-script-url': 'error',
            'prefer-const': 'error',
            'no-var': 'error',
            'object-shorthand': 'error',
            'prefer-arrow-callback': 'error',
            'prefer-template': 'error',

            // Code-health budgets (warnings, not gates)
            'max-lines': ['warn', { max: 500, skipBlankLines: true, skipComments: true }],
            'max-lines-per-function': ['warn', { max: 50, skipBlankLines: true, skipComments: true }],
            complexity: ['warn', 10],
            'max-depth': ['warn', 4],
            'max-params': ['warn', 5],
        },
    },
]);
