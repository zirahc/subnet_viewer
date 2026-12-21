/**
 * Toast stack (bottom right). The list is a polite live region that is always
 * mounted, so new toasts are announced. Each toast dismisses itself after its
 * TTL; the countdown pauses while the toast is hovered or focused.
 */
import { useEffect, useRef, useState } from 'react';
import type { FocusEvent } from 'react';
import { Link } from 'wouter';
import { clearToasts, dismissToast, useToasts } from '../lib/notify';
import type { Toast } from '../lib/notify';
import { IconX } from './icons';
import { Button, IconButton, SeverityIcon } from './ui';

export function Toasts() {
  const toasts = useToasts();
  return (
    <section className="toasts" aria-label="Notifications">
      {toasts.length > 1 && (
        <div className="toasts-head">
          <Button size="sm" variant="secondary" onClick={clearToasts}>
            Dismiss all
          </Button>
        </div>
      )}
      <ol className="toast-list" aria-live="polite" aria-relevant="additions">
        {toasts.map((t) => (
          <ToastView key={t.id} toast={t} />
        ))}
      </ol>
    </section>
  );
}

function ToastView({ toast: t }: { toast: Toast }) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;
  const remaining = useRef(t.ttlMs);

  useEffect(() => {
    if (t.ttlMs <= 0 || paused) return;
    const start = Date.now();
    const timer = setTimeout(() => dismissToast(t.id), Math.max(0, remaining.current));
    return () => {
      clearTimeout(timer);
      remaining.current -= Date.now() - start;
    };
  }, [paused, t.id, t.ttlMs]);

  const onBlur = (e: FocusEvent<HTMLLIElement>): void => {
    if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setFocused(false);
  };

  return (
    <li
      className={`toast toast-${t.tone}`}
      data-paused={paused || undefined}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={onBlur}
    >
      <SeverityIcon severity={t.tone} />
      <div className="toast-text">
        {t.href ? (
          <Link href={t.href} className="toast-title toast-link" onClick={() => dismissToast(t.id)}>
            {t.title}
          </Link>
        ) : (
          <p className="toast-title">{t.title}</p>
        )}
        {t.body && <p className="toast-body">{t.body}</p>}
      </div>
      <IconButton
        size="sm"
        className="toast-close"
        label="Dismiss notification"
        icon={<IconX size={14} />}
        tooltip={false}
        onClick={() => dismissToast(t.id)}
      />
      {t.ttlMs > 0 && <span className="toast-timer" aria-hidden="true" style={{ animationDuration: `${t.ttlMs}ms` }} />}
    </li>
  );
}
