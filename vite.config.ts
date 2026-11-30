import { defineConfig } from 'vitest/config'

// Relative base so the build also works when served from a sub-path or inlined into a single page.
export default defineConfig({
  base: './',
  test: { exclude: ['node_modules/**', 'dist/**', '.claude/**'] },
})
