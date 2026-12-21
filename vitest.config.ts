import { defineConfig } from 'vitest/config';

// Tests live next to the code in both the server and the web app. vite.config.ts sets
// root to src/web for the app build, so the test runner gets its own config here.
export default defineConfig({
  test: {
    include: ['src/**/*.test.{ts,tsx}'],
    environment: 'node',
  },
});
