// Touch gestures for the phone layout (styles.css, css/mobile.css):
//   - swipe right in a chat / Stream / any main-pane view: back to the list (like the ‹ button),
//     the pane follows the finger and the list shows underneath;
//   - swipe right from the left edge of the list: opens the ☰ panel; swipe left on the open panel: closes it.
// Elements that need horizontal touches for themselves are left alone: text fields, the Agents terminal,
// the Stream timeline, menus, sliders, anything horizontally scrollable, and [data-noswipe] (opt-out for other
// gestures, e.g. a swipe on a message). A touchmove whose default another handler prevented also cancels the swipe.
import { useSyncExternalStore } from 'react';
import { getState, setState } from '../core/store';
import { isPhone } from '../core/util';
import { layerOpen } from '../core/escLayers';

const SKIP = 'input,textarea,select,[contenteditable],[data-noswipe],#hd.pick .hd-side,.hd-wrap,.hd-term,.hd-text,#tl,#ctx,#viewer,.md-lb,#modal,#jump,#stk,.cv-search,audio,video,.xterm';
const EDGE = 32; // px from the left edge where a swipe opens the ☰ panel
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

/** true while the phone layout (max-width 760px) is active; re-renders on change. */
export function usePhone(): boolean {
  return useSyncExternalStore(cb => { isPhone.addEventListener('change', cb); return () => isPhone.removeEventListener('change', cb); }, () => isPhone.matches);
}

/** Can el (or an ancestor up to the root) scroll horizontally toward the swipe? Then the swipe is a scroll. */
function scrollsX(el: Element | null, dir: number): boolean {
  for (; el && el !== document.body; el = el.parentElement) {
    if (el.scrollWidth <= el.clientWidth + 1) continue;
    const ox = getComputedStyle(el).overflowX;
    if (ox !== 'auto' && ox !== 'scroll') continue;
    if (dir > 0 ? el.scrollLeft > 0 : el.scrollLeft + el.clientWidth < el.scrollWidth - 1) return true;
  }
  return false;
}

type Kind = 'back' | 'open' | 'close';

export function startGestures(): () => void {
  let t: { x: number; y: number; t0: number; kind: Kind; el: Element; on: boolean; dx: number } | null = null;
  let pane: HTMLElement | null = null;

  const blocked = () => {
    const s = getState();
    return !!(s.dialog || s.viewer) || layerOpen() || !!getSelection()?.toString(); // layers: photo viewer, dialogs, menus, select mode
  };

  const start = (e: TouchEvent) => {
    t = null;
    if (!isPhone.matches || e.touches.length !== 1 || blocked()) return;
    const target = e.target as Element;
    if (!(target instanceof Element) || target.closest(SKIP)) return;
    const p = e.touches[0], body = document.body.classList;
    let kind: Kind;
    if (body.contains('nav-open')) kind = 'close';
    else if (body.contains('in-chat')) kind = 'back';
    else if (p.clientX <= EDGE) kind = 'open';
    else return;
    t = { x: p.clientX, y: p.clientY, t0: e.timeStamp, kind, el: target, on: false, dx: 0 };
  };

  const move = (e: TouchEvent) => {
    if (!t) return;
    if (e.touches.length !== 1 || (e.defaultPrevented && !t.on)) { cancel(); return; }
    const p = e.touches[0], dx = p.clientX - t.x, dy = p.clientY - t.y;
    if (!t.on) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      const want = t.kind === 'close' ? -1 : 1;
      // mostly horizontal, in the right direction, and nothing under the finger scrolls that way
      if (Math.abs(dx) < Math.abs(dy) * 1.5 || Math.sign(dx) !== want || scrollsX(t.el, want)) { t = null; return; }
      t.on = true;
      t.x = p.clientX; // start following from here, so the pane doesn't jump by the 10px dead zone
      if (t.kind !== 'open') {
        pane = document.getElementById(t.kind === 'back' ? 'main' : 'nav');
        if (pane) { pane.style.transition = 'none'; if (t.kind === 'back') document.body.classList.add('swipe-back'); }
      }
    }
    if (e.cancelable) e.preventDefault(); // the swipe owns this touch: no vertical scroll meanwhile
    t.dx = p.clientX - t.x;
    if (pane && t.kind === 'back') pane.style.transform = `translateX(${Math.max(0, t.dx)}px)`;
    if (pane && t.kind === 'close') pane.style.transform = `translateX(${Math.min(0, t.dx)}px)`;
  };

  const settle = (el: HTMLElement, to: string, then: () => void) => {
    if (reduced.matches) { then(); return; }
    el.style.transition = 'transform .16s ease-out';
    el.style.transform = to;
    let done = false;
    const fin = () => { if (!done) { done = true; then(); } };
    el.addEventListener('transitionend', fin, { once: true });
    setTimeout(fin, 220);
  };
  const clear = (el: HTMLElement | null) => {
    if (!el) return;
    el.style.transition = '';
    el.style.transform = '';
    document.body.classList.remove('swipe-back');
  };

  const end = (e: TouchEvent) => {
    const g = t;
    t = null;
    if (!g || !g.on) return;
    const el = pane;
    pane = null;
    const dist = Math.abs(g.dx), speed = dist / Math.max(1, e.timeStamp - g.t0);
    const width = el?.offsetWidth || innerWidth;
    const go = dist > Math.min(120, width * 0.33) || (dist > 40 && speed > 0.45);
    if (g.kind === 'open') { if (go || dist > 50) setState({ navOpen: true }); return; }
    if (!el) return;
    if (!go) { settle(el, 'translateX(0)', () => clear(el)); return; }
    if (g.kind === 'close') { clear(el); setState({ navOpen: false }); return; }
    settle(el, `translateX(${width}px)`, () => {
      document.getElementById('mback')?.click(); // same as ‹: history back, or close the pane
      requestAnimationFrame(() => clear(el));
    });
  };

  const cancel = () => {
    if (t?.on && pane) { const el = pane; settle(el, 'translateX(0)', () => clear(el)); }
    t = null;
    pane = null;
  };

  document.addEventListener('touchstart', start, { passive: true });
  document.addEventListener('touchmove', move, { passive: false });
  document.addEventListener('touchend', end, { passive: true });
  document.addEventListener('touchcancel', cancel, { passive: true });
  return () => {
    document.removeEventListener('touchstart', start);
    document.removeEventListener('touchmove', move);
    document.removeEventListener('touchend', end);
    document.removeEventListener('touchcancel', cancel);
  };
}
