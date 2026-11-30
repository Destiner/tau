import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [vue()],
  define: {
    'import.meta.env.TAURI_ENV_PLATFORM': JSON.stringify(
      process.env.TAURI_ENV_PLATFORM ?? '',
    ),
  },
  worker: { format: 'es' as const },

  // Keep Rust errors visible alongside Vite output.
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: false,
    host: host || false,
    hmr: host
      ? {
          protocol: 'ws',
          host,
        }
      : undefined,
    watch: {
      ignored: ['**/src-tauri/**'],
    },
  },
}));
