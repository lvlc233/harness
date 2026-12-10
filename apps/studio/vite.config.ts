import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * 开发代理：宿主只接受同源写请求（Origin 必须与 Host 完全相等），而浏览器在
 * dev server 下会带上 `Origin: http://127.0.0.1:<dev port>`。代理把 `/api` 与
 * `/ui-plugins` 转到宿主，并去掉 Origin（缺头时宿主按非浏览器请求放行），
 * 这样浏览器侧始终是同源。
 *
 * 生产不走代理：用 `HARNESS_DIST=apps/studio/dist` 让宿主直接伺服这份产物。
 */
const host = process.env.HARNESS_HOST ?? 'http://127.0.0.1:4173'

/** 去掉 Origin，避免宿主把 dev server 的 Origin 与自己的 Host 判成跨站。 */
function stripOrigin(proxy: { on(event: 'proxyReq', listener: (request: { removeHeader(name: string): void }) => void): void }): void {
  proxy.on('proxyReq', (request) => {
    request.removeHeader('origin')
    request.removeHeader('referer')
  })
}

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: false,
    proxy: {
      '/api': { target: host, changeOrigin: true, configure: stripOrigin },
      '/ui-plugins': { target: host, changeOrigin: true, configure: stripOrigin },
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined
          const path = id.replace(/\\/g, '/')
          if (/node_modules\/(?:react|react-dom|scheduler)\//.test(path)) return 'react'
          // 高亮与 markdown 分开：两者合起来未压缩超过 1 MiB，Vite 的最小化会把整个
          // 分块交给 esbuild，超大分块会走临时文件中转。
          if (/node_modules\/(?:highlight\.js|lowlight)\//.test(path)) return 'highlight'
          if (/node_modules\/(?:react-markdown|remark-|rehype-|mdast-|micromark|hast-|unist-|vfile|unified|bail|trough|devlop|escape-string-regexp|markdown-table|ccount|character-entities|property-information|space-separated-tokens|comma-separated-tokens|decode-named-character-reference|html-url-attributes|trim-lines|parse-entities|stringify-entities|zwitch|longest-streak|estree-util-is-identifier-name|is-plain-obj|style-to-object|inline-style-parser|extend|lucide)/.test(path)) return 'markdown'
          return 'vendor'
        },
      },
    },
  },
})
