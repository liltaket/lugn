import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    exclude: ['**/node_modules/**', '**/dist/**'],
    clearMocks: true,
    restoreMocks: true,
    // A few long fake-clock runs (a season of window loops, a night of
    // bedtime fades) take several seconds on a busy or instrumented runner.
    testTimeout: 20_000,
    coverage: {
      provider: 'v8',
      include: [
        'src/**/*.{ts,js}',
        'web/**/*.js',
        'agents/browser-extension/src/**/*.{ts,js}',
      ],
      reporter: ['text-summary', 'json-summary', 'json', 'html'],
      reportsDirectory: 'coverage',
    },
  },
});
