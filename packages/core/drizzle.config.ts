import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: './src/storage/sqlite/schema.ts',
  out: './drizzle',
  dialect: 'sqlite'
});
