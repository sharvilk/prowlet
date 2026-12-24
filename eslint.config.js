// @ts-check
import js from '@eslint/js'
import tseslint from 'typescript-eslint'

const PURE = 'Pure core: '

export default tseslint.config(
  // Not the project: worktrees are other checkouts and .scratch/ holds throwaway copies and probes. ESLint does not read
  // .gitignore, so a lint run from the main checkout would otherwise judge their files too.
  {
    ignores: [
      '**/node_modules/**',
      'dist/**',
      '.test-dist/**',
      '.worktrees/**',
      '.scratch/**',
      '.stage/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    // The window's page runs in a browser.
    files: ['src/window/**/*.js'],
    languageOptions: {
      globals: {
        document: 'readonly',
        window: 'readonly',
        location: 'readonly',
        history: 'readonly',
        fetch: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        HTMLElement: 'readonly',
        CSS: 'readonly',
      },
    },
  },
  {
    files: ['**/*.mjs'],
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        URL: 'readonly',
        AbortController: 'readonly',
      },
    },
  },
  {
    // Programs are started in one place only, by argument vector.
    files: ['src/**/*.ts', 'tests/**/*.ts'],
    ignores: ['src/ports/process.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'node:child_process',
              message: 'Start programs through the process port (src/ports/process.ts).',
            },
            {
              name: 'child_process',
              message: 'Start programs through the process port (src/ports/process.ts).',
            },
          ],
        },
      ],
    },
  },
  {
    // The same rule for dynamic import(): a program is never started from anywhere else.
    files: ['src/**/*.ts', 'tests/**/*.ts'],
    ignores: ['src/ports/process.ts', 'src/core/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportExpression[source.value=/^(node:)?child_process$/]',
          message: 'Start programs through the process port (src/ports/process.ts).',
        },
      ],
    },
  },
  {
    // Pure core: no I/O, no clock, no randomness, no timers of its own. Time and chance come in
    // as parameters (a Clock, an Rng), so every rule can be tested at any instant.
    files: ['src/core/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              // Allow-list: only relative modules. No bare specifiers, no node: built-ins, no packages.
              regex: '^(?!\\.\\.?/)',
              message:
                'Pure core: import only relative modules from src/core. Reach the outside world through a port.',
            },
            {
              // A path may step up (..) only as a leading ../core/, and never step out again after it:
              // './../index.js' and '../core/../index.js' both leave src/core.
              regex: '^(?!\\.\\./core/)(.*/)?\\.\\.(/|$)',
              message: 'Pure core: do not import from outside src/core.',
            },
            {
              regex: '^\\.\\./core/(.*/)?\\.\\.(/|$)',
              message: 'Pure core: do not import from outside src/core.',
            },
            {
              group: ['**/ports/*', '**/ports'],
              message: 'Pure core: depend on the port types in core, never on an implementation.',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        { name: 'process', message: PURE + 'no process access; pass what you need in.' },
        { name: 'global', message: PURE + 'no globals; pass what you need in.' },
        { name: 'console', message: PURE + 'no output; return data and let the shell print it.' },
        { name: 'module', message: PURE + 'no CommonJS module access.' },
        { name: 'require', message: PURE + 'no require; import from core only.' },
        { name: 'setTimeout', message: PURE + 'timers belong to the shell around it.' },
        { name: 'setInterval', message: PURE + 'timers belong to the shell around it.' },
        { name: 'setImmediate', message: PURE + 'timers belong to the shell around it.' },
        { name: 'queueMicrotask', message: PURE + 'scheduling belongs to the shell around it.' },
        { name: 'fetch', message: PURE + 'no network.' },
        { name: 'crypto', message: PURE + 'take randomness as an Rng.' },
        { name: 'performance', message: PURE + 'take the time as a Clock.' },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "MemberExpression[object.name='Date'][property.name='now']",
          message: PURE + 'take the time from a Clock instead of Date.now().',
        },
        {
          selector: "MemberExpression[object.name='Date'][computed=true][property.value='now']",
          message: PURE + 'take the time from a Clock instead of Date.now().',
        },
        {
          selector:
            "VariableDeclarator[init.name='Date'] > ObjectPattern > Property[key.name='now']",
          message: PURE + 'take the time from a Clock instead of Date.now().',
        },
        {
          selector: "CallExpression[callee.name='Date']",
          message: PURE + 'take the time from a Clock instead of Date().',
        },
        {
          selector: "MemberExpression[object.name='AbortSignal'][property.name='timeout']",
          message: PURE + 'timers belong to the shell around it.',
        },
        {
          selector: "NewExpression[callee.name='Date'][arguments.length=0]",
          message: PURE + 'take the time from a Clock instead of new Date().',
        },
        {
          selector: "MemberExpression[object.name='Math'][property.name='random']",
          message: PURE + 'take randomness from an Rng instead of Math.random().',
        },
        {
          selector: "MemberExpression[object.name='Math'][computed=true][property.value='random']",
          message: PURE + 'take randomness from an Rng instead of Math.random().',
        },
        {
          selector:
            "VariableDeclarator[init.name='Math'] > ObjectPattern > Property[key.name='random']",
          message: PURE + 'take randomness from an Rng instead of Math.random().',
        },
        {
          selector:
            "VariableDeclarator[init.name='Math'] > ObjectPattern > Property[key.value='random']",
          message: PURE + 'take randomness from an Rng instead of Math.random().',
        },
        {
          selector: "MemberExpression[object.name='globalThis']",
          message: PURE + 'no globals; pass what you need in.',
        },
        {
          selector: 'ImportExpression',
          message: PURE + 'no dynamic import(); import statically from core only.',
        },
        {
          selector: "CallExpression[callee.name='require']",
          message: PURE + 'no require(); import from core only.',
        },
      ],
    },
  },
)
