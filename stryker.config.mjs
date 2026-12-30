/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  packageManager: 'npm',
  testRunner: 'vitest',
  vitest: {
    configFile: 'vitest.config.ts',
    related: true
  },
  mutate: [
    'packages/core/src/pipeline/sync-pipeline.ts',
    'packages/core/src/scheduler/sync-scheduler.ts',
    'packages/adapters/spotify/src/web-login.ts'
  ],
  incremental: true,
  incrementalFile: 'reports/mutation/stryker-incremental.json',
  reporters: ['clear-text', 'progress', 'json'],
  jsonReporter: {
    fileName: 'reports/mutation/mutation.json'
  },
  tempDirName: '.stryker-tmp',
  coverageAnalysis: 'perTest',
  concurrency: 4,
  timeoutMS: 30_000,
  timeoutFactor: 2
};
