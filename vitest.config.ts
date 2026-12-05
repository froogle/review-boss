import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'server',
          include: ['server/**/*.test.ts', 'shared/**/*.test.ts', 'scripts/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        plugins: [react()],
        test: {
          name: 'web',
          include: ['web/**/*.test.tsx'],
          environment: 'jsdom',
          setupFiles: ['web/testSetup.ts'],
        },
      },
    ],
    coverage: {
      provider: 'v8',
      include: ['server/**/*.ts', 'web/**/*.{ts,tsx}', 'shared/**/*.ts'],
      exclude: [
        '**/*.test.{ts,tsx}',
        'server/testing/**',
        'web/testing/**',
        'web/testSetup.ts',
        'web/smoke/**',
        'web/dist/**',
        '**/*.d.ts',
      ],
      reporter: ['text-summary', 'json-summary', 'html', 'lcov'],
      // The floor is the coverage measured at the end of the engineering overhaul, at or above the
      // baseline in docs/engineering/BASELINE.md.
      // Raise these when coverage rises; never lower them.
      thresholds: {
        lines: 91.2,
        statements: 89.6,
        functions: 90.2,
        branches: 83.7,
      },
    },
  },
});
