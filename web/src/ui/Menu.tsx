import { useEffect, useLayoutEffect, useRef } from 'react';
import { pushLayer } from './layers';

interface Props {
  /** Where to open it (viewport coordinates); it is kept on screen. */
  at: { x: number; y: number };
  onClose: () => void;
  children: React.ReactNode;
  /** Accessible name. */
  label?: string;
  id?: string;
  /** Default: the kit's look (ui-menu). */
  className?: string;
  /** Move the keyboard focus to the first item on open, and back when it closes (default: yes, except on touch screens, where it would pop up the keyboard again). */
  autoFocus?: boolean;
}

const coarse = matchMedia('(pointer: coarse)');
const ITEMS = '[role=menuitem]:not(:disabled), .it:not(:disabled)';

/**
 * A floating menu at a point. Closes on Esc, a click/tap outside, or a resize; ↑/↓/Home/End move between items
 * (buttons with role="menuitem" or class "it"); focus returns to where it was.
 */
export function Menu({ at, onClose, children, label, id, className = 'ui-menu', autoFocus = !coarse.matches }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => { // every render: items can appear (submenus, more reactions)
    const el = ref.current!, r = el.getBoundingClientRect(), vv = window.visualViewport;
    const minX = vv?.offsetLeft ?? 0, minY = vv?.offsetTop ?? 0;
    const maxW = vv?.width ?? innerWidth, maxH = vv?.height ?? innerHeight;
    el.style.left = Math.max(minX + 8, Math.min(at.x, minX + maxW - r.width - 8)) + 'px';
    el.style.top = Math.max(minY + 8, Math.min(at.y, minY + maxH - r.height - 8)) + 'px';
  });
  useEffect(() => {
    const shut = () => close.current();
    const pop = pushLayer({ el: () => ref.current, close: shut, trap: false, restore: autoFocus });
    const outside = (e: Event) => { if (!ref.current?.contains(e.target as Node)) shut(); };
    document.addEventListener('mousedown', outside);
    document.addEventListener('touchstart', outside, { passive: true });
    addEventListener('resize', shut);
    window.visualViewport?.addEventListener('resize', shut);
    const raf = autoFocus ? requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>(ITEMS)?.focus({ preventScroll: true })) : 0;
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('touchstart', outside);
      removeEventListener('resize', shut);
      window.visualViewport?.removeEventListener('resize', shut);
      pop();
    };
  }, []);
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const its = [...e.currentTarget.querySelectorAll<HTMLElement>(ITEMS)], n = its.length;
    if (!n) return;
    const i = its.indexOf(document.activeElement as HTMLElement);
    const to = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : e.key === 'ArrowDown' ? (i + 1) % n : (i < 0 ? n - 1 : (i + n - 1) % n);
    its[to].focus();
  };
  return <div ref={ref} id={id} className={className} role="menu" aria-label={label} onKeyDown={onKeyDown}>{children}</div>;
}

/** A menu item button: closes the menu (via close) and runs fn. */
export function MenuItem({ onSelect, children, danger, title, disabled }: { onSelect: () => void; children: React.ReactNode; danger?: boolean; title?: string; disabled?: boolean }) {
  return <button type="button" role="menuitem" className={'it' + (danger ? ' ui-danger-text' : '')} title={title} disabled={disabled} onClick={onSelect}>{children}</button>;
}
