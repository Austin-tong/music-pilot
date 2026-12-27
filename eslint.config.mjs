import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'packages/web/dist/**',
      'node_modules/**',
      'state/**',
      '.agents/**',
      '**/*.d.ts',
      'eslint.config.mjs'
    ]
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked.map((cfg) => ({
    ...cfg,
    files: ['packages/**/*.ts', 'vitest.config.ts'],
    ignores: ['packages/web/**']
  })),
  ...tseslint.configs.recommendedTypeChecked.map((cfg) => ({
    ...cfg,
    files: ['packages/web/src/**/*.{ts,tsx}', 'packages/web/vite.config.ts']
  })),
  {
    files: ['packages/**/*.ts', 'vitest.config.ts'],
    ignores: ['packages/web/**'],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.typecheck.json'],
        tsconfigRootDir: import.meta.dirname
      }
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }
      ]
    }
  },
  {
    files: ['packages/web/src/**/*.{ts,tsx}', 'packages/web/vite.config.ts'],
    languageOptions: {
      parserOptions: {
        project: ['./packages/web/tsconfig.json'],
        tsconfigRootDir: import.meta.dirname
      }
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }
      ]
    }
  },
  {
    files: ['packages/core/src/**/*.ts', 'packages/server/src/**/*.ts'],
    ignores: [
      'packages/core/src/__tests__/**/*.ts',
      'packages/server/src/__tests__/**/*.ts',
      'packages/core/src/storage/sqlite/cli-migrate.ts',
      'packages/server/src/main.ts'
    ],
    rules: {
      'no-console': 'error'
    }
  },
  {
    files: ['packages/core/src/**/*.ts', 'packages/server/src/**/*.ts'],
    ignores: [
      'packages/core/src/storage/sqlite/**/*.ts',
      'packages/core/src/llm/**/*.ts',
      'packages/core/src/__tests__/**/*.ts',
      'packages/server/src/__tests__/**/*.ts'
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                'drizzle-orm',
                'drizzle-orm/*',
                'better-sqlite3',
                '@earendil-works/pi-ai',
                '@earendil-works/pi-ai/*',
                '@mariozechner/pi-ai',
                '@mariozechner/pi-ai/*',
                '**/storage/sqlite/schema*'
              ],
              message:
                '业务层禁止直接引用 Drizzle、SQLite 驱动、数据库表对象或特定 LLM SDK，请通过 Seam 访问。'
            }
          ]
        }
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'ImportExpression > Literal[value=/^(drizzle-orm(\\/.*)?|better-sqlite3|@earendil-works\\/pi-ai(\\/.*)?|@mariozechner\\/pi-ai(\\/.*)?|.*storage\\/sqlite\\/schema.*)$/]',
          message:
            '业务层禁止通过动态 import() 绕过 Seam 边界引用 Drizzle、SQLite 驱动、数据库表对象或特定 LLM SDK。'
        },
        {
          selector:
            'ImportExpression > TemplateLiteral[expressions.length=0] > TemplateElement[value.cooked=/^(drizzle-orm(\\/.*)?|better-sqlite3|@earendil-works\\/pi-ai(\\/.*)?|@mariozechner\\/pi-ai(\\/.*)?|.*storage\\/sqlite\\/schema.*)$/]',
          message:
            '业务层禁止通过模板字面量动态 import() 绕过 Seam 边界引用 Drizzle、SQLite 驱动、数据库表对象或特定 LLM SDK。'
        },
        {
          selector:
            'TSImportType[source.value=/^(drizzle-orm(\\/.*)?|better-sqlite3|@earendil-works\\/pi-ai(\\/.*)?|@mariozechner\\/pi-ai(\\/.*)?|.*storage\\/sqlite\\/schema.*)$/]',
          message:
            '业务层禁止通过 import() 类型引用绕过 Seam 边界引用 Drizzle、SQLite 驱动、数据库表对象或特定 LLM SDK。'
        }
      ]
    }
  }
);
