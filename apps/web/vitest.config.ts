import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Keep unit tests scoped to src/; Playwright specs live in e2e/.
    include: ['src/**/*.{test,spec}.?(c|m)[jt]s?(x)'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/e2e/**']
  }
});

