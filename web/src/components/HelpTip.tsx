import { type ReactNode, useEffect, useRef, useState } from 'react'

interface HelpTipProps {
  label: string
  children: ReactNode
}

export function HelpTip({ label, children }: HelpTipProps) {
  const [hovered, setHovered] = useState(false)
  const [pinned, setPinned] = useState(false)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const open = hovered || pinned

  useEffect(() => {
    if (!pinned) return
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setPinned(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPinned(false)
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [pinned])

  return (
    <span
      ref={rootRef}
      className="help-tip"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        type="button"
        className={`help-tip-btn ${open ? 'active' : ''}`}
        aria-label={label}
        aria-expanded={open}
        onClick={(e) => {
          e.preventDefault()
          e.stopPropagation()
          setPinned((prev) => !prev)
        }}
      >
        ?
      </button>
      {open && (
        <span className="help-tip-popover" role="tooltip">
          {children}
        </span>
      )}
    </span>
  )
}
