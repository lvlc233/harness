import { useState } from 'react'
import { ArrowUpRight, FileBarChart2, Layers, Maximize2 } from 'lucide-react'
import type { ChatArtifactItem } from '@new-harness/client-ui-core/types'
import { useUIStore } from '@new-harness/client-ui-core/store'

export function ArtifactCard({ item }: { item: ChatArtifactItem }) {
  const openFile = useUIStore((state) => state.openFile)
  const [preview, setPreview] = useState(false)

  return (
    <section className="artifact-card">
      <button
        type="button"
        className="artifact-main"
        onClick={() => setPreview((value) => !value)}
        aria-expanded={preview}
      >
        <span className="artifact-thumb" data-kind={item.artifactKind}>
          {item.artifactKind === 'report' ? <FileBarChart2 size={16} /> : <Layers size={16} />}
          <span className="artifact-thumb-lines">
            <i />
            <i />
            <i />
          </span>
        </span>
        <span className="artifact-meta">
          <span className="artifact-eyebrow">产物</span>
          <span className="artifact-title">{item.title}</span>
          <span className="artifact-sub">{item.subtitle}</span>
        </span>
        <span className="artifact-side">
          <span className="artifact-path mono">{item.path}</span>
          <span className="artifact-size mono">{item.meta}</span>
        </span>
        <Maximize2 size={13} className="artifact-expand" />
      </button>
      {preview && (
        <div className="artifact-preview">
          <div className="artifact-preview-bar">
            <span className="dot" />
            <span className="dot" />
            <span className="dot" />
            <span className="artifact-preview-url mono">{item.path}</span>
          </div>
          {item.artifactKind === 'report' ? (
            <div className="artifact-preview-report">
              <div className="artifact-preview-h1" />
              <div className="artifact-preview-line w80" />
              <div className="artifact-preview-line w95" />
              <div className="artifact-preview-line w60" />
              <div className="artifact-preview-h2" />
              <div className="artifact-preview-line w88" />
              <div className="artifact-preview-line w72" />
            </div>
          ) : (
            <div className="artifact-preview-page">
              <div className="artifact-preview-rail" />
              <div className="artifact-preview-canvas">
                <div className="artifact-preview-card" />
                <div className="artifact-preview-line w70" />
                <div className="artifact-preview-line w90" />
                <div className="artifact-preview-pill" />
              </div>
            </div>
          )}
        </div>
      )}
      <footer className="artifact-foot">
        <span>由当前会话生成 · 只读快照</span>
        <button type="button" className="artifact-open" onClick={() => openFile(item.path)}>
          在文件中打开 <ArrowUpRight size={11} />
        </button>
      </footer>
    </section>
  )
}
