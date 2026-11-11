import { defineConfig } from 'vite';
import { i18nPlugin } from './i18nPlugin';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [i18nPlugin(), react()],
  server: { port: 5173, strictPort: true, proxy: { '/api': { target: 'http://127.0.0.1:8790', changeOrigin: false } } },
  build: { outDir: 'dist', assetsDir: 'assets', sourcemap: false, target: 'es2022' }
});
