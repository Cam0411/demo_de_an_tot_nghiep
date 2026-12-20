import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Dev: `npm run dev` (http://localhost:5173) proxies /api to the analytics server (backend, :4100).
// If the server requires ANALYTICS_API_KEY, the proxy adds it here so the key never reaches the browser.
export default defineConfig({
  plugins: [react()],
  // Vitest: unit tests of pure functions (src/**/*.test.js). Playwright tests live in e2e/.
  test: {
    include: ['src/**/*.test.js'],
    environment: 'node',
    env: { TZ: 'Asia/Ho_Chi_Minh' },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: process.env.ANALYTICS_API_URL || 'http://127.0.0.1:4100',
        changeOrigin: true,
        headers: process.env.ANALYTICS_API_KEY ? { 'x-api-key': process.env.ANALYTICS_API_KEY } : {},
      },
    },
  },
});
