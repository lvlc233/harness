import { useEffect, useRef, type ReactNode } from 'react'
import { cn } from '@new-harness/client-ui-core/format'

export function Logo({ size = 30, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="harness-logo-gradient" x1="4" y1="2" x2="28" y2="31" gradientUnits="userSpaceOnUse">
          <stop stopColor="var(--accent-2)" />
          <stop offset="1" stopColor="var(--accent)" />
        </linearGradient>
      </defs>
      <rect x="1" y="1" width="30" height="30" rx="8.5" fill="url(#harness-logo-gradient)" />
      <path
        d="M11 9.5v13M21 9.5v13M11 16h10"
        stroke="var(--on-accent)"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
      <circle cx="16" cy="16" r="1.7" fill="var(--on-accent)" />
    </svg>
  )
}

export function Wordmark({ compact = false }: { compact?: boolean }) {
  return (
    <span className="wordmark">
      <span className="wordmark-name">HARNESS</span>
      {!compact && <span className="wordmark-version">0.1</span>}
    </span>
  )
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="kbd">{children}</kbd>
}

interface MenuProps {
  open: boolean
  onClose: () => void
  align?: 'left' | 'right'
  up?: boolean
  children: ReactNode
  className?: string
  width?: number
}

export function Menu({ open, onClose, align = 'right', up, children, className, width }: MenuProps) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, onClose])

  if (!open) return null

  return (
    <div
      ref={ref}
      className={cn('menu', align, up && 'up', className)}
      style={width ? { width } : undefined}
      role="menu"
    >
      {children}
    </div>
  )
}

export function MenuItem({
  icon,
  children,
  hint,
  danger,
  active,
  onClick,
}: {
  icon?: ReactNode
  children: ReactNode
  hint?: ReactNode
  danger?: boolean
  active?: boolean
  onClick?: () => void
}) {
  return (
    <button
      type="button"
      className="menu-item"
      data-danger={danger || undefined}
      data-active={active || undefined}
      onClick={onClick}
      role="menuitem"
    >
      {icon}
      <span className="truncate">{children}</span>
      {hint && <span className="menu-hint">{hint}</span>}
      {active && <span className="menu-check">✓</span>}
    </button>
  )
}
