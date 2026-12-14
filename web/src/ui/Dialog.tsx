import { useEffect, useId, useRef } from 'react';
import { FOCUSABLE, pushLayer } from './layers';
import { IconButton } from './IconButton';

interface Props {
  /** The heading (and accessible name). */
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  /** Classes for the box and the backdrop; given, they replace the kit's own (ui-dlg / ui-ov). */
  className?: string;
  overlayClass?: string;
  wide?: boolean;
  /** Children draw the whole box (their own heading and close button); title is then only the accessible name. */
  bare?: boolean;
  /** A click on the backdrop closes it (default); off for forms being filled in. */
  closeOnBackdrop?: boolean;
  /** CSS selector of the element to focus first; default: [autofocus], [data-autofocus], else the first focusable. */
  initialFocus?: string;
}

/** A modal dialog: Esc and the ✕ close it, Tab stays inside, focus returns to where it was. */
export function Dialog({ title, onClose, children, className, overlayClass, wide, bare, closeOnBackdrop = true, initialFocus }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const id = useId();
  useEffect(() => {
    const pop = pushLayer({ el: () => box.current, close: () => close.current(), trap: true });
    const el = box.current;
    if (el && !el.contains(document.activeElement)) {
      const f = (initialFocus && el.querySelector<HTMLElement>(initialFocus))
        || el.querySelector<HTMLElement>('[autofocus], [data-autofocus]')
        || el.querySelector('.ui-dlg-body')?.querySelector<HTMLElement>(FOCUSABLE)
        || el.querySelector<HTMLElement>(FOCUSABLE);
      (f || el).focus({ preventScroll: true });
    }
    return pop;
  }, []);
  return (
    <div className={overlayClass ?? 'ui-ov'} onMouseDown={e => { if (closeOnBackdrop && e.target === e.currentTarget) onClose(); }}>
      <div ref={box} className={(className ?? 'ui-dlg') + (wide ? ' wide' : '')} role="dialog" aria-modal="true"
        aria-label={bare ? title : undefined} aria-labelledby={bare ? undefined : id} tabIndex={-1}>
        {bare ? children : <>
          <div className="ui-dlg-head">
            <h3 id={id}>{title}</h3>
            <IconButton label="Close" shortcut="Esc" className="ui-x" onClick={onClose}>✕</IconButton>
          </div>
          <div className="ui-dlg-body">{children}</div>
        </>}
      </div>
    </div>
  );
}
