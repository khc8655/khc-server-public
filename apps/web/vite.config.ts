import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          if (!normalized.includes('/node_modules/')) return undefined;
          if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(normalized)) {
            return 'vendor-react';
          }
          if (/\/node_modules\/@tanstack\//.test(normalized)) {
            return 'vendor-tanstack';
          }
          if (/\/node_modules\/zod\//.test(normalized)) {
            return 'vendor-zod';
          }
          return undefined;
        },
      },
    },
  },
});
