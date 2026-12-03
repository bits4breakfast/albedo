import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'scripts/**/*.test.ts'],
    // Web APIs jsdom lacks and a dependency relies on; see the file.
    setupFiles: ['src/lib/jsdomBlobStream.testing.ts'],
  },
});
