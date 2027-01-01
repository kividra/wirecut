import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'

interface HelpTipProps {
  label: string
  children: ReactNode
}

export function HelpTip({ label, children }: HelpTipProps) {
  const [open, setOpen] = useState(false)
  const [placement, setPlacement] = useState<{
    vertical: 'top' | 'bottom'
    horizontal: 'left' | 'right'
  }>({ vertical: 'top', horizontal: 'left' })
  const rootRef = useRef<HTMLSpanElement | null>(null)

  useLayoutEffect(() => {
    if (!open || !rootRef.current) return
    const rect = rootRef.current.getBoundingClientRect()
    const vertical = rect.top < 190 ? 'bottom' : 'top'
    const horizontal = rect.left + 300 > window.innerWidth - 16 ? 'right' : 'left'
    setPlacement((prev) =>
      prev.vertical === vertical && prev.horizontal === horizontal
        ? prev
        : { vertical, horizontal }
    )
  }, [open])

  useEffect(() => {
    if (!open) return
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open])

  return (
    <span ref={rootRef} className="help-tip">
      <button
        type="button"
        className={`help-tip-btn ${open ? 'active' : ''}`}
        aria-label={label}
        aria-expanded={open}
        onClick={(e) => {
          e.preventDefault()
          e.stopPropagation()
          setOpen((prev) => !prev)
        }}
      >
        ?
      </button>
      {open && (
        <span
          className={`help-tip-popover help-tip-popover--${placement.vertical} help-tip-popover--${placement.horizontal}`}
          role="tooltip"
        >
          {children}
        </span>
      )}
    </span>
  )
}
