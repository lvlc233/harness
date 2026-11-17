import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5178,
    strictPort: true,
    proxy: {
      '/api/harness/': {
        target: 'http://127.0.0.1:4173',
        changeOrigin: true,
        bypass(req) {
          const host = req.headers.host
          const origin = req.headers.origin
          const site = req.headers['sec-fetch-site']
          if (
            !host || !['127.0.0.1:5178', 'localhost:5178'].includes(host) ||
            (origin && origin !== `http://${host}`) ||
            (site && site !== 'same-origin' && site !== 'none')
          ) return false
          const [path, query] = (req.url ?? '').split('?', 2)
          const workspaceIds = new URLSearchParams(query).getAll('workspaceId')
          const canRead = req.method === 'GET' &&
            (/^\/api\/harness\/(?:status|models|projects?|runs\/[a-f\d-]{36}(?:\/(?:resume|events|usage|outputs\/[a-f\d]{64}))?)$/.test(path) ||
              ((path === '/api/harness/runs' || path === '/api/harness/runs/search') &&
                workspaceIds.length === 1 && !!workspaceIds[0].trim()))
          const canWrite = req.method === 'POST' &&
            (path === '/api/harness/projects' ||
              /^\/api\/harness\/runs(?:\/[a-f\d-]{36}\/(?:respond|cancel|resume|steer))?$/.test(path))
          if (!canRead && !canWrite) return false
          if (origin) req.headers.origin = 'http://127.0.0.1:4173'
        },
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          'vendor-react': ['react', 'react-dom'],
          'vendor-markdown': ['react-markdown', 'remark-gfm', 'rehype-highlight'],
          'vendor-highlight': [
            'highlight.js/lib/core',
            'highlight.js/lib/languages/bash',
            'highlight.js/lib/languages/css',
            'highlight.js/lib/languages/javascript',
            'highlight.js/lib/languages/json',
            'highlight.js/lib/languages/markdown',
            'highlight.js/lib/languages/typescript',
            'highlight.js/lib/languages/xml',
            'highlight.js/lib/languages/yaml',
          ],
        },
      },
    },
  },
})
