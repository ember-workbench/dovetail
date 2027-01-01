import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import ember from 'eslint-plugin-ember/recommended'
import emberTemplates from 'eslint-plugin-ember/configs/template-lint-migration'
import prettier from 'eslint-config-prettier'
import globals from 'globals'

// The Ember packages and apps. The other packages are plain TypeScript (AGENTS.md).
const emberFiles = [
  'packages/ember/**',
  'packages/notifications/**',
  'packages/inspector/**',
  'docs-app/**',
  'test-app/**',
]

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/dist-jig/**',
      '**/declarations/**',
      '**/*.d.ts',
      'docs/**',
      'ruby/**',
      // The Ember Workbench release kit: a copy, checked by scripts/release-kit.test.mjs.
      'scripts/release-kit/**',
      // The Ember Workbench footer kit: a copy and the component that it writes, checked by
      // scripts/workbench-footer.test.mjs.
      'scripts/workbench-footer/**',
      'docs-app/app/components/workbench-footer.gts',
      'docs-app/app/components/workbench-header.gts',
      // The Ember Workbench "Works on" kit: a copy, checked by scripts/workbench-works-on.test.mjs.
      'scripts/workbench-works-on/**',
      // The registry of the CLI: copies of the add-on source, built by packages/cli.
      'packages/cli/registry/**',
      'test-app/config/**',
      'docs-app/config/**',
      'docs-app/tmp/**',
      'test-app/tmp/**',
      '**/*.cjs',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    // Tests and build tooling are not in the publishable projects, so they use the tools project.
    files: [
      '*.config.ts',
      'eslint.config.js',
      'packages/*/tsup.config.ts',
      'packages/*/vitest.config.ts',
      'packages/*/tests/**/*.ts',
      'packages/*/suite/**/*.ts',
    ],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: './tsconfig.tools.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  // The Ember packages: `.gts` needs the Ember parser. These rules do not use type information.
  ...[ember.configs.base, ember.configs.gts].map(config => ({ ...config, files: emberFiles })),
  // The template rules of ember-template-lint, as rules of eslint-plugin-ember.
  ...emberTemplates.map(config => ({
    ...config,
    files: emberFiles.map(glob => `${glob}/*.gts`),
  })),
  {
    // `dovetail add` copies a component into an app as one file, with no stylesheet, so its style is
    // inline. A story or a test gives its component a box of a fixed size, for that file only.
    files: ['packages/**/*.gts', 'test-app/**/*.gts'],
    rules: { 'ember/template-no-inline-styles': 'off' },
  },
  {
    // A form with no name is not a landmark. With a name it is one, and then two lists of comments on
    // one page have the same landmark two times. The name of each form is on its field.
    files: ['packages/ember/src/components/dovetail/comments.gts'],
    rules: { 'ember/template-no-duplicate-landmark-elements': 'off' },
  },
  {
    // A click in the conversation marks it as read. It is not a control: a user of the keyboard gets
    // the same from `focusin`.
    files: ['packages/ember/src/components/dovetail/support-chat.gts'],
    rules: { 'ember/template-no-invalid-interactive': ['error', { ignoredTags: ['section'] }] },
  },
  {
    files: emberFiles.map(glob => `${glob}/*.{ts,gts}`),
    languageOptions: {
      parser: ember.parser,
      parserOptions: { projectService: false, project: null },
      globals: globals.browser,
    },
  },
  {
    // The scripts and the CLI are plain Node modules. No TypeScript project has them.
    files: [
      'scripts/**/*.mjs',
      'packages/cli/**/*.mjs',
      ...emberFiles.map(glob => `${glob}/*.mjs`),
    ],
    languageOptions: {
      parserOptions: { projectService: false, project: null },
      globals: globals.node,
    },
  },
  prettier,
)
