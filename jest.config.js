module.exports = {
    preset: 'ts-jest',
    testEnvironment: 'jsdom',
    roots: ['<rootDir>/src', '<rootDir>/tests'],
    testMatch: [
        '**/__tests__/**/*.+(ts|tsx|js)',
        '**/*.(test|spec).+(ts|tsx|js)'
    ],
    transform: {
        '^.+\\.(ts|tsx)$': ['ts-jest', {
            tsconfig: 'tsconfig.json'
        }]
    },
    collectCoverageFrom: [
        'src/**/*.{ts,tsx}',
        '!src/**/*.d.ts',
        '!src/main.ts',
        '!src/**/index.ts'
    ],
    coverageDirectory: 'coverage',
    coverageReporters: ['text', 'lcov', 'html'],
    // Floors sit 3-5 points below what the suite actually measures (see the
    // comment on each), so a real regression fails CI while day-to-day noise —
    // a reformat, a new branch in a low-coverage file — does not.
    //
    // `src/main.ts` stays out of `collectCoverageFrom` on purpose: it is
    // load-bearing for the bundle (the plugin class, `processYouTubeVideo` and
    // the settings/load path all live there) and is exercised indirectly
    // through `tests/unit/pipeline.spec.ts` with every collaborator stubbed.
    // Including it would report ~0% for those lines and sink the averages
    // without adding a floor anyone could act on.
    coverageThreshold: {
        global: {
            // Measured 2026-12-18 over what the directories below do not claim (the
            // src/*.ts top-level files plus src/constants): 93.74% lines (659/703),
            // 83.74% branches (340/406). Rose from 41.84% / 44.48% once the settings
            // tab, note saving and video metadata were tested end to end.
            lines: 88,
            branches: 78,
        },
        // Measured 58.26% (254/436) — one client per provider.
        './src/ai/': {
            lines: 54
        },
        // Measured 60.63% (764/1260, cache included) — the core of the plugin.
        './src/services/': {
            lines: 56
        },
        // Measured 100% (3/3) — format templates and config are constants.
        './src/templates/': {
            lines: 95
        },
        // Measured 72.1% (799/1108) on 2026-12-17, once the Obsidian mock could
        // open the real modal (tests/__mocks__/obsidian-dom.ts + Scope + the
        // workspace event hub; see tests/unit/youtube-url-modal.spec.ts) and the
        // settings tab drove ConfirmationModal through import / reset.
        './src/components/': {
            lines: 68
        }
    },
    setupFilesAfterEnv: ['<rootDir>/tests/setup.ts'],
    moduleNameMapper: {
        '^@/(.*)$': '<rootDir>/src/$1',
        '^@tests/(.*)$': '<rootDir>/tests/$1',
        '^obsidian$': '<rootDir>/tests/__mocks__/obsidian.ts'
    },
    transformIgnorePatterns: [
        'node_modules/(?!(obsidian)/)'
    ]
};