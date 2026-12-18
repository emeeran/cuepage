// ESLint flat config (ESLint 10 + typescript-eslint 8).
//
// Formatting is owned by Prettier (.prettierrc): quotes, semicolons, trailing
// commas, spacing, line endings and the 120-column width are all enforced
// there, so no formatting rules live here — ESLint deprecated its own in v8.53
// and a second formatter would only disagree with the first. This file is for
// correctness and code-health rules.

import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
    {
        // Only the plugin source is linted (`npm run lint` = `eslint src`).
        ignores: ['node_modules/', 'dist/', 'build/', 'coverage/', 'main.js', 'tests/', 'extension/'],
    },

    {
        files: ['src/**/*.ts'],
        extends: [js.configs.recommended, ...tseslint.configs.recommended],
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'module',
            globals: { ...globals.browser, ...globals.node },
            parserOptions: {
                // Typed linting (needed by no-floating-promises & co.) via the
                // project service, which finds the nearest tsconfig.json itself.
                projectService: true,
                tsconfigRootDir: import.meta.dirname,
            },
        },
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
            'no-console': 'warn',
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

    {
        // The logger is the one place that is meant to write to the console.
        files: ['src/services/logger.ts'],
        rules: { 'no-console': 'off' },
    },
);
