import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'node',
    include: ['packages/**/__tests__/**/*.test.{ts,tsx}'],
    testTimeout: 30_000
  }
});
