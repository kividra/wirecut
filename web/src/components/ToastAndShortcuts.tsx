import { Keyboard, X } from 'lucide-react'

export interface ToastItem {
  id: number
  message: string
  variant?: 'info' | 'error'
  actionLabel?: string
  onAction?: () => void
}

export function ToastBar({
  toasts,
  onDismiss,
}: {
  toasts: ToastItem[]
  onDismiss: (id: number) => void
}) {
  if (toasts.length === 0) return null
  return (
    <div className="sf-toast-stack" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={`sf-toast ${t.variant === 'error' ? 'sf-toast-error' : ''}`}
        >
          <span className="sf-toast-msg">{t.message}</span>
          {t.actionLabel && t.onAction && (
            <button
              type="button"
              className="sf-toast-action"
              onClick={() => {
                t.onAction?.()
                onDismiss(t.id)
              }}
            >
              {t.actionLabel}
            </button>
          )}
          <button
            type="button"
            className="sf-toast-close"
            aria-label="Dismiss notification"
            onClick={() => onDismiss(t.id)}
          >
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  )
}

const SHORTCUTS: ReadonlyArray<readonly [string, string]> = [
  ['W / S', 'Move to previous / next story'],
  ['Q / Enter', 'Open focused story in Clean Reader'],
  ['Shift + Q', 'Open original article in new tab'],
  ['E', 'Bookmark / save story'],
  ['A / D', 'Highlight upvote / downvote on focused story'],
  ['Space', 'Confirm highlighted upvote / downvote'],
  ['F / /', 'Focus search bar'],
  ['R', 'Sync & refresh feed'],
  ['?', 'Toggle this shortcuts guide'],
  ['Esc', 'Clear highlight or close overlay'],
]

export function KeyboardShortcutsModal({
  onClose,
}: {
  onClose: () => void
}) {
  return (
    <div
      className="modal-backdrop"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Keyboard Shortcuts"
    >
      <div
        className="modal-sheet"
        style={{ maxWidth: 440, padding: 22 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 14,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Keyboard size={17} style={{ color: 'var(--ink-secondary)' }} />
            <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600 }}>
              Keyboard Shortcuts
            </h2>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="Close shortcuts"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {SHORTCUTS.map(([keys, desc]) => (
            <div
              key={keys}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                padding: '6px 0',
                borderBottom: '1px solid var(--border-subtle)',
                fontSize: '0.84rem',
              }}
            >
              <span style={{ color: 'var(--ink-secondary)' }}>{desc}</span>
              <kbd className="sf-kbd">{keys}</kbd>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
