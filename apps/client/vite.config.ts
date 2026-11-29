import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/** 浏览器运行时按用途分块，避免整个依赖图落在同一个入口 chunk 里。 */
function vendorChunk(id: string): string | undefined {
  if (!id.includes('node_modules')) return undefined
  const path = id.replace(/\\/g, '/')
  // React 运行时与 markdown 渲染链各自一块，其余第三方依赖进 vendor。
  if (/node_modules\/(?:react|react-dom|scheduler)\//.test(path)) return 'react'
  if (
    /node_modules\/(?:react-markdown|remark-|rehype-|highlight\.js|lowlight|mdast-|micromark|hast-|unist-|vfile|unified|bail|trough|devlop|escape-string-regexp|markdown-table|ccount|character-entities|property-information|space-separated-tokens|comma-separated-tokens|decode-named-character-reference|html-url-attributes|trim-lines|parse-entities|stringify-entities|zwitch|longest-streak|estree-util-is-identifier-name|is-plain-obj|style-to-object|inline-style-parser|extend)/.test(
      path,
    )
  ) {
    return 'markdown'
  }
  return 'vendor'
}

export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      output: { manualChunks: vendorChunk },
    },
  },
})
