import type { ReactNode, SVGProps } from 'react'

/**
 * Studio 的图标集：24 网格、1.6 描边、圆头圆角，全部为内联 SVG。
 *
 * 不引入图标库：这套界面只有约三十个动作，统一的手绘几何比第三方图标集更
 * 容易保持笔画、转角与视觉重量的同一语言。
 */
export type IconName =
  | 'command'
  | 'search'
  | 'close'
  | 'plus'
  | 'chevron-down'
  | 'chevron-right'
  | 'settings'
  | 'sessions'
  | 'files'
  | 'file'
  | 'folder'
  | 'tasks'
  | 'terminal'
  | 'usage'
  | 'trace'
  | 'extensions'
  | 'subagents'
  | 'send'
  | 'stop'
  | 'paperclip'
  | 'image'
  | 'copy'
  | 'check'
  | 'alert'
  | 'info'
  | 'clock'
  | 'branch'
  | 'refresh'
  | 'more'
  | 'sun'
  | 'moon'
  | 'bolt'
  | 'plan'
  | 'tool'
  | 'external'
  | 'lock'
  | 'download'
  | 'trash'
  | 'play'
  | 'expand'
  | 'pin'

const paths: Record<IconName, ReactNode> = {
  command: (
    <>
      <path d="M9 9V7a2 2 0 1 0-2 2h2Z" />
      <path d="M9 9h6m0 0V7a2 2 0 1 1 2 2h-2Z" />
      <path d="M15 15h2a2 2 0 1 1-2 2v-2Z" />
      <path d="M15 15H9m0 0H7a2 2 0 1 1 2-2v2Z" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m16 16 4 4" />
    </>
  ),
  close: <path d="M6 6l12 12M18 6 6 18" />,
  plus: <path d="M12 5v14M5 12h14" />,
  'chevron-down': <path d="m7 9.5 5 5 5-5" />,
  'chevron-right': <path d="m9.5 7 5 5-5 5" />,
  settings: (
    <>
      <circle cx="12" cy="12" r="3.4" />
      <path d="M12 3v2.4M12 18.6V21M3 12h2.4M18.6 12H21M5.6 5.6l1.7 1.7M16.7 16.7l1.7 1.7M18.4 5.6l-1.7 1.7M7.3 16.7l-1.7 1.7" />
    </>
  ),
  sessions: (
    <path d="M4.5 6.8A2.6 2.6 0 0 1 7.1 4.2h9.8a2.6 2.6 0 0 1 2.6 2.6v6.9a2.6 2.6 0 0 1-2.6 2.6H9.4l-4.9 3.9V6.8Z" />
  ),
  files: (
    <>
      <path d="M8 4.5h6.5L19 9v9a1.5 1.5 0 0 1-1.5 1.5H8A1.5 1.5 0 0 1 6.5 18V6A1.5 1.5 0 0 1 8 4.5Z" />
      <path d="M14.5 4.5V9H19" />
    </>
  ),
  file: (
    <>
      <path d="M13.5 3.5H7.8A1.8 1.8 0 0 0 6 5.3v13.4a1.8 1.8 0 0 0 1.8 1.8h8.4a1.8 1.8 0 0 0 1.8-1.8V7.7l-4.5-4.2Z" />
      <path d="M13.5 3.5v4.7H18" />
    </>
  ),
  folder: (
    <path d="M3.5 7.6A1.6 1.6 0 0 1 5.1 6h3.7l2 2.5h8.1a1.6 1.6 0 0 1 1.6 1.6v8.3a1.6 1.6 0 0 1-1.6 1.6H5.1a1.6 1.6 0 0 1-1.6-1.6V7.6Z" />
  ),
  tasks: (
    <>
      <path d="M5 7.5h3M5 12h3M5 16.5h3" />
      <path d="M11 7.5h8M11 12h8M11 16.5h8" />
    </>
  ),
  terminal: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.4" />
      <path d="m7.5 9 3 3-3 3M12.5 15h4" />
    </>
  ),
  usage: (
    <>
      <path d="M5 19V13M10 19V7M15 19v-8M20 19V4" strokeLinecap="round" />
    </>
  ),
  trace: <path d="M3 12h3.2l2.3-6 3.6 12 3-8 1.9 4H21" />,
  extensions: (
    <>
      <rect x="4" y="4" width="6.4" height="6.4" rx="1.6" />
      <rect x="13.6" y="4" width="6.4" height="6.4" rx="1.6" />
      <rect x="4" y="13.6" width="6.4" height="6.4" rx="1.6" />
      <rect x="13.6" y="13.6" width="6.4" height="6.4" rx="1.6" />
    </>
  ),
  subagents: (
    <>
      <circle cx="12" cy="5.5" r="2.4" />
      <circle cx="5.5" cy="18" r="2.4" />
      <circle cx="18.5" cy="18" r="2.4" />
      <path d="M10.4 7.7 7 15.6M13.6 7.7l3.4 7.9M8 18h8" />
    </>
  ),
  send: <path d="M12 19V5M6.5 10.5 12 5l5.5 5.5" />,
  stop: <rect x="7.5" y="7.5" width="9" height="9" rx="2" fill="currentColor" stroke="none" />,
  paperclip: (
    <path d="M16.8 11.2 11 17a3.7 3.7 0 0 1-5.2-5.2l6.4-6.4a2.5 2.5 0 0 1 3.5 3.5l-6.3 6.3a1.3 1.3 0 0 1-1.8-1.8l5.5-5.5" />
  ),
  image: (
    <>
      <rect x="3.8" y="4.8" width="16.4" height="14.4" rx="2.2" />
      <circle cx="9" cy="10" r="1.6" />
      <path d="m5 17 4.8-4.6 3.2 3 2.6-2.4L20 16.5" />
    </>
  ),
  copy: (
    <>
      <rect x="8.5" y="8.5" width="11" height="11" rx="2" />
      <path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v7.5A1.5 1.5 0 0 0 6 15h2.5" />
    </>
  ),
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  alert: (
    <>
      <path d="M12 4.2 21 19H3L12 4.2Z" />
      <path d="M12 9.4v4.4M12 16.6v.4" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5M12 8v.4" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 1.8" />
    </>
  ),
  branch: (
    <>
      <circle cx="6.5" cy="6" r="2.2" />
      <circle cx="6.5" cy="18" r="2.2" />
      <circle cx="17.5" cy="12" r="2.2" />
      <path d="M6.5 8.2v7.6M8.7 6.8c2.4 0 6.6.6 6.6 5.2" />
    </>
  ),
  refresh: (
    <>
      <path d="M20 12a8 8 0 1 1-2.6-5.9" />
      <path d="M20 4v4.5h-4.5" />
    </>
  ),
  more: (
    <>
      <circle cx="5.5" cy="12" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="18.5" cy="12" r="1.2" fill="currentColor" stroke="none" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.8v2.2M12 19v2.2M2.8 12H5M19 12h2.2M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M19.1 4.9l-1.6 1.6M6.5 17.5l-1.6 1.6" />
    </>
  ),
  moon: <path d="M20 13.4A8.6 8.6 0 0 1 10.6 4a8.6 8.6 0 1 0 9.4 9.4Z" />,
  bolt: <path d="M13.2 2.8 5.5 13h5.3l-1 8.2 7.7-10.2h-5.3l1-8.2Z" />,
  plan: (
    <>
      <path d="M9 6.5h11M9 12h11M9 17.5h11" />
      <path d="M4.2 6.5h.4M4.2 12h.4M4.2 17.5h.4" />
    </>
  ),
  tool: (
    <path d="M14.3 6.4a3.9 3.9 0 1 0 4.2 5.9L21 9.7l-2.6-1 1-2.6-2.6 1-1-2.6-2.5 2.3Zm-3.8 5.3-6.1 6.1a1.7 1.7 0 0 0 2.4 2.4l6.1-6.1" />
  ),
  external: (
    <>
      <path d="M14 4.5h5.5V10M19.5 4.5 11 13" />
      <path d="M19.5 14v4a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 18V6A1.5 1.5 0 0 1 6 4.5h4" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="10" width="14" height="10" rx="2.4" />
      <path d="M8.5 10V7.5a3.5 3.5 0 0 1 7 0V10" />
    </>
  ),
  download: (
    <>
      <path d="M12 4v10M7.5 10 12 14.5 16.5 10" />
      <path d="M4.5 16.5v2A1.5 1.5 0 0 0 6 20h12a1.5 1.5 0 0 0 1.5-1.5v-2" />
    </>
  ),
  trash: (
    <>
      <path d="M4.5 6.5h15M9.5 6.5V4.8h5v1.7M6.5 6.5l.8 12a1.5 1.5 0 0 0 1.5 1.5h6.4a1.5 1.5 0 0 0 1.5-1.5l.8-12" />
    </>
  ),
  play: <path d="M8 5.5 18 12 8 18.5v-13Z" fill="currentColor" stroke="none" />,
  expand: (
    <path d="M9 4.5H4.5V9M15 4.5h4.5V9M9 19.5H4.5V15M15 19.5h4.5V15" />
  ),
  pin: (
    <>
      <path d="M9.5 4h5M10 4v5.6L7.6 12.4a1 1 0 0 0 .8 1.6h7.2a1 1 0 0 0 .8-1.6L14 9.6V4" />
      <path d="M12 14v6" />
    </>
  ),
}

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'name'> {
  name: IconName
  size?: number
}

/**
 * 渲染一个图标。
 * @param props - 图标名、尺寸与透传给 svg 的属性。
 * @returns 内联 SVG。
 */
export function Icon({ name, size = 18, ...rest }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {paths[name]}
    </svg>
  )
}
