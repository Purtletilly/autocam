import { defineConfig } from 'vite'

// Relative base so the build also works when served from a sub-path or inlined into a single page.
export default defineConfig({ base: './' })
