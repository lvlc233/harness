import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// 代理白名单只放行工作台实际用到的会话与运行接口；uuid 与路由形状固定，避免放行其他路径。
const uuid = '[a-f\\d-]{36}'
const canReadPath = new RegExp(
  `^/api/harness/(?:status|models|projects?|sessions|sessions/${uuid}|` +
  `runs/${uuid}(?:/(?:resume|events|usage|outputs/[a-f\\d]{64}))?)$`,
)
const canWritePath = new RegExp(
  `^/api/harness/(?:projects|sessions(?:/${uuid}/restore)?|` +
  `runs(?:/${uuid}/(?:respond|cancel|resume|steer|retry|fork))?)$`,
)
const canUpdateSessionPath = new RegExp(`^/api/harness/sessions/${uuid}$`)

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
          const params = new URLSearchParams(query)
          const scoped = (name: string) => {
            const values = params.getAll(name)
            return values.length === 1 && !!values[0].trim()
          }
          const canRead = req.method === 'GET' &&
            (canReadPath.test(path) ||
              (path === '/api/harness/runs' && (scoped('workspaceId') || scoped('sessionId'))) ||
              (path === '/api/harness/runs/search' && scoped('workspaceId')))
          const canWrite =
            (req.method === 'POST' && canWritePath.test(path)) ||
            ((req.method === 'PATCH' || req.method === 'DELETE') && canUpdateSessionPath.test(path))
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
