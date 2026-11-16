import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// 开发时（npm run dev）把 /api 转给本机的薄服务端（npm start，默认 127.0.0.1:8787），前端用同源相对路径就能调到。
// 没有起服务端时 /api/health 失败，AI 微调静默关闭，其它功能照常。正式部署时由服务端自己托管 dist，不需要代理。
// 端口不是 8787 时：XH_API_PROXY=http://127.0.0.1:端口 npm run dev
const apiTarget = process.env.XH_API_PROXY || 'http://127.0.0.1:8787';

export default defineConfig({
  plugins: [react()],
  build: { target: 'es2022' },
  server: {
    proxy: {
      '/api': { target: apiTarget, changeOrigin: false },
    },
  },
});
