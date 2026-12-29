import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// 開發期間轉送 API 與即時連線的後端網址。
const apiTarget = process.env.API_TARGET || 'http://localhost:4000';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            // 框架可跨頁快取。只合併共用圖示，個別頁面的圖示仍隨該頁載入。
            { name: 'framework', test: /node_modules[\\/](react|react-dom|react-router|react-router-dom|scheduler)[\\/]/ },
            { name: 'icons', test: /node_modules[\\/]lucide-react[\\/]/, minShareCount: 2 },
          ],
        },
      },
    },
  },
  server: {
    proxy: {
      // 保留瀏覽器送來的 Host，讓 API 和 WebSocket 都能核對同源請求。
      '/api': {
        target: apiTarget,
        changeOrigin: false,
      },
      '/socket.io': {
        target: apiTarget,
        changeOrigin: false,
        ws: true,
      },
    },
  },
});
