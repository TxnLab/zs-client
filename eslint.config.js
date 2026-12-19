import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import prettier from 'eslint-config-prettier'

export default tseslint.config(
  {
    ignores: [
      'dist',
      // Nitro's build output (gitignored, like `dist`): emitted by `pnpm build`
      // and never meant to be linted. Without this, a `pnpm lint` after any
      // build traverses the bundled server artifacts and floods with no-undef.
      '.output',
      'node_modules',
      'src/routeTree.gen.ts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    files: ['scripts/**/*.{js,mjs,cjs}'],
    languageOptions: {
      // Node-side build tooling; declare the host globals it relies on.
      globals: {
        process: 'readonly',
        console: 'readonly',
        Buffer: 'readonly',
        __dirname: 'readonly',
        __filename: 'readonly',
        module: 'readonly',
        require: 'readonly',
        // Node 18+ web globals used by build tooling (e.g. Edge Config publish).
        URL: 'readonly',
        fetch: 'readonly',
      },
    },
  },
)
