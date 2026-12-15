// Builds the dashboard (app/) into dist/dashboard/. Everything in public/ (the setup page at /, the
// CPAP import page) is copied through untouched, so those pages need no build.
import { defineConfig } from 'vite'

export default defineConfig({
  root: 'app',
  publicDir: '../public',
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    rollupOptions: { input: { dashboard: 'app/dashboard/index.html' } },
  },
})
