import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/** 开发代理：把 API 转到 atelier-host，去掉 Origin 以满足同源写。 */
const host = process.env.ATELIER_HOST ?? 'http://127.0.0.1:4175'

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5174,
    strictPort: false,
    proxy: {
      '/api': {
        target: host,
        changeOrigin: true,
        configure(proxy) {
          proxy.on('proxyReq', (request) => {
            request.removeHeader('origin')
            request.removeHeader('referer')
          })
        },
      },
    },
  },
})
