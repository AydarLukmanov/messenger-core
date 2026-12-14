// Fitting a live xterm terminal to its box (Agents → Terminal and Projects → a task's agent → Terminal):
// font and cell size, the grid that fits a box, and touch scrolling on phones.
import type { Terminal } from '@xterm/xterm';
import { isPhone, isTouch } from '../core/util';

export const FONT = '"SF Mono", Menlo, ui-monospace, monospace';
// monospace cell width per px of font, measured once (xterm's columns match it exactly)
export const CHW = (() => {
  const c = document.createElement('canvas').getContext('2d');
  if (!c) return 0.6;
  c.font = '100px ' + FONT;
  return c.measureText('MMMMMMMMMM').width / 1000 || 0.6;
})();

/**
 * Row height in px for a font size, exactly as xterm 5 draws it: canvas font metrics (ascent + descent)
 * rounded up to whole pixels (12.4px → 15px, not 12.4 × 1.17 = 14.5). A fixed ratio made tall grids overflow
 * their box by up to a few rows, hiding the bottom of the terminal (the agent's prompt). Cached per 0.1px.
 */
const rowCache = new Map<number, number>();
let metricsCtx: CanvasRenderingContext2D | null | undefined;
export const rowH = (f: number): number => {
  const k = Math.round(f * 10) / 10;
  let h = rowCache.get(k);
  if (h == null) {
    if (metricsCtx === undefined) metricsCtx = document.createElement('canvas').getContext('2d');
    if (metricsCtx) metricsCtx.font = k + 'px ' + FONT;
    const m = metricsCtx?.measureText('W');
    if (m && 'fontBoundingBoxAscent' in m && m.fontBoundingBoxAscent + m.fontBoundingBoxDescent > 0) {
      h = Math.ceil(m.fontBoundingBoxAscent + m.fontBoundingBoxDescent);
    } else { // older browsers: xterm measures a span then
      const s = document.createElement('span');
      s.textContent = 'W'.repeat(32);
      s.style.cssText = 'position:absolute;visibility:hidden;white-space:pre;font-kerning:none;font-family:' + FONT + ';font-size:' + k + 'px';
      document.body.appendChild(s);
      h = Math.ceil(s.getBoundingClientRect().height) || Math.ceil(k * 1.2);
      s.remove();
    }
    rowCache.set(k, h);
  }
  return h;
};

export const isMobileView = () => isPhone.matches || isTouch.matches;
export const fitSize = (w: number, h: number) => {
  const f = isMobileView() ? 11 : 13;
  return {
    cols: Math.max(40, Math.floor((w - 12) / (f * CHW))),
    rows: Math.max(10, Math.floor((h - 12) / rowH(f))),
  };
};

/** The largest font (0.1px steps, at most 15) at which a cols × rows grid fits a w × h box, but not below the readable minimum (the box scrolls then). */
export const fitFont = (w: number, h: number, cols: number, rows: number): number => {
  const min = isMobileView() ? 7 : 9;
  if (w <= 0 || h <= 0) return min;
  let f = Math.floor(Math.min(15, (w - 12) / (cols * CHW), (h - 12) / (rows * 1.1)) * 10) / 10;
  while (f > min && rows * rowH(f) > h - 10) f = Math.round((f - 0.1) * 10) / 10;
  return Math.max(min, f);
};

/**
 * When the grid is still taller than its box (readable-minimum font, another device's bigger size), keep the
 * box scrolled to the bottom, where the prompt is, unless the reader scrolled up in it.
 */
export function pinBottom(wrap: HTMLElement, term: Terminal): () => void {
  let pinned = true;
  const onScroll = () => { if (wrap.classList.contains('hd-chatmode')) return; pinned = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 8; };
  const stick = () => {
    // Chat view lies over the terminal (position:absolute in this box): a scrolled box would move it up
    if (wrap.classList.contains('hd-chatmode')) { if (wrap.scrollTop) wrap.scrollTop = 0; return; }
    if (pinned && wrap.scrollHeight > wrap.clientHeight) wrap.scrollTop = wrap.scrollHeight;
  };
  wrap.addEventListener('scroll', onScroll, { passive: true });
  const r = term.onRender(stick);
  const z = term.onResize(() => requestAnimationFrame(stick));
  const ro = new ResizeObserver(stick);
  ro.observe(wrap);
  if (term.element) ro.observe(term.element);
  return () => { wrap.removeEventListener('scroll', onScroll); r.dispose(); z.dispose(); ro.disconnect(); };
}

/**
 * Touch scrolling for xterm.js on phones/tablets:
 * - xterm.js ignores touch events whenever mouse tracking is active (Claude Code, agy, Codex, tmux)
 *   and doesn't translate touch drags in alternate-screen apps (less, man), and has no inertia in
 *   normal scrollback.
 * - Captures vertical single-finger drags on the terminal, scrolls .xterm-viewport with momentum
 *   in normal buffer, or dispatches line-based WheelEvents to term.element in mouse/alt-screen mode
 *   so xterm emits the active mouse-wheel protocol or arrow keys.
 * - xterm scrolls by whole rows: in normal scrollback the drawn rows are shifted by the remaining pixels,
 *   so they stay under the finger, and settle on a whole row at the end.
 * - A redraw replaces the text under the finger, and a touch whose target left the page reports nothing more
 *   to its parents: .xterm-rows is pointer-events:none (styles.css), so the target is the lasting .xterm-screen.
 * - Leaves horizontal pan (when .hd-wrap overflows), pinch-zoom, taps, and TextView/FinishedView native.
 */
export function attachTouchScroll(wrap: HTMLElement, host: HTMLElement, term: Terminal): () => void {
  let mode: 'ignore' | 'pending' | 'v' | 'h' = 'ignore';
  let startX = 0, startY = 0, lastX = 0, lastY = 0, lastTime = 0;
  let vel = 0, pxAccum = 0, lineAccum = 0;
  let raf = 0;

  const stopMomentum = () => { if (raf) { cancelAnimationFrame(raf); raf = 0; } };

  // pixel-smooth scrollback: the rows are drawn for line drawnY; shift them to where scrollTop really is
  let drawnY = term.buffer.active.viewportY, smooth = false;
  const shift = () => {
    const screen = term.element?.querySelector('.xterm-screen') as HTMLElement | null;
    const vp = term.element?.querySelector('.xterm-viewport') as HTMLElement | null;
    if (!screen || !vp) return;
    const off = smooth && term.buffer.active.type === 'normal' ? drawnY * (screen.offsetHeight / term.rows) - vp.scrollTop : 0;
    screen.style.transform = Math.abs(off) < 0.25 ? '' : 'translateY(' + off.toFixed(2) + 'px)';
    term.element!.style.overflow = smooth ? 'hidden' : '';
  };
  const rendered = term.onRender(() => { drawnY = term.buffer.active.viewportY; if (smooth) shift(); if (probe) calibrate(); });

  // lines a program scrolls per wheel report (Claude Code 1, others 3…), measured on a lone first report,
  // so that text moves as far as the finger does
  let perReport = 1, probe: { rows: string[]; dir: number; at: number } | null = null, measured = false;
  const screenRows = () => {
    const b = term.buffer.active;
    return Array.from({ length: term.rows }, (_, i) => b.getLine(b.viewportY + i)?.translateToString(true).trim() ?? '');
  };
  const calibrate = () => {
    if (!probe) return;
    if (performance.now() - probe.at > 600) { probe = null; return; }
    const now = screenRows(), old = probe.rows, n = old.length;
    let best = 0, score = 0;
    for (let k = 0; k <= 6; k++) {
      let hits = 0;
      for (let i = 0; i + k < n; i++) {
        const a = probe.dir > 0 ? old[i + k] : old[i], b = probe.dir > 0 ? now[i] : now[i + k];
        if (a.length > 3 && a === b) hits++;
      }
      if (hits > score) { score = hits; best = k; }
    }
    if (best > 0 && score >= 3) { perReport = best; measured = true; probe = null; }
  };
  /** The gesture is over: glide to the nearest whole row, where xterm draws unshifted. */
  const settle = () => {
    raf = 0;
    const screen = term.element?.querySelector('.xterm-screen') as HTMLElement | null;
    const vp = term.element?.querySelector('.xterm-viewport') as HTMLElement | null;
    if (!smooth || !screen || !vp || term.buffer.active.type !== 'normal') { smooth = false; shift(); return; }
    const rowH = screen.offsetHeight / term.rows;
    const target = Math.min(Math.round(vp.scrollTop / rowH) * rowH, vp.scrollHeight - vp.clientHeight);
    const d = target - vp.scrollTop;
    if (Math.abs(d) < 1 && drawnY === term.buffer.active.viewportY) { vp.scrollTop = target; smooth = false; shift(); return; }
    if (Math.abs(d) >= 1) vp.scrollTop += Math.sign(d) * Math.max(1, Math.abs(d) * 0.3);
    shift();
    raf = requestAnimationFrame(settle);
  };

  const applyScroll = (dy: number, clientX: number, clientY: number): boolean => {
    const el = term.element;
    if (!el) return false;
    const mouse = term.modes.mouseTrackingMode !== 'none';
    const alt = term.buffer.active.type === 'alternate';
    if (mouse || alt) {
      const screen = el.querySelector('.xterm-screen') as HTMLElement | null;
      const rect = (screen ?? el).getBoundingClientRect();
      const rowH = Math.max(12, rect.height / Math.max(1, term.rows));
      const step = mouse ? rowH * perReport : rowH;
      lineAccum += dy;
      // the first report goes alone and its effect is awaited (briefly) to learn the program's step
      if (probe && performance.now() - probe.at > 150) probe = null;
      if (mouse && probe) return true;
      let steps = Math.trunc(lineAccum / step);
      if (steps !== 0) {
        if (mouse && !measured) {
          steps = Math.sign(steps);
          probe = { rows: screenRows(), dir: steps, at: performance.now() };
        }
        lineAccum -= steps * step;
        const x = Math.min(rect.right - 1, Math.max(rect.left + 1, clientX));
        const y = Math.min(rect.bottom - 1, Math.max(rect.top + 1, clientY));
        const dir = steps > 0 ? 1 : -1;
        const count = Math.min(Math.abs(steps), 12);
        for (let i = 0; i < count; i++) {
          el.dispatchEvent(new WheelEvent('wheel', {
            deltaY: dir,
            deltaMode: WheelEvent.DOM_DELTA_LINE,
            clientX: x,
            clientY: y,
            bubbles: false,
            cancelable: true,
          }));
        }
      }
      return true;
    }
    const vp = el.querySelector('.xterm-viewport') as HTMLElement | null;
    if (!vp) return false;
    pxAccum += dy;
    const px = Math.trunc(pxAccum);
    if (px !== 0) {
      pxAccum -= px;
      const prev = vp.scrollTop;
      smooth = true;
      vp.scrollTop = prev + px;
      shift();
      if (vp.scrollTop === prev) return false;
    }
    return true;
  };

  const onStart = (e: TouchEvent) => {
    stopMomentum();
    const target = e.target as Node | null;
    if (e.touches.length !== 1 || !target || (target !== wrap && !host.contains(target))) {
      mode = 'ignore';
      return;
    }
    const t = e.touches[0];
    mode = 'pending';
    startX = lastX = t.clientX;
    startY = lastY = t.clientY;
    lastTime = performance.now();
    vel = 0;
    pxAccum = 0;
    lineAccum = 0;
    measured = false; // another program may run here now
    probe = null;
    if (host.contains(target)) e.stopPropagation();
  };

  const onMove = (e: TouchEvent) => {
    if (mode === 'ignore' || mode === 'h') return;
    if (e.touches.length !== 1) { mode = 'ignore'; return; }
    const t = e.touches[0];
    const cx = t.clientX, cy = t.clientY;
    if (mode === 'pending') {
      const dx = cx - startX, dy = cy - startY;
      if (Math.hypot(dx, dy) < 6) return;
      if (Math.abs(dx) > Math.abs(dy) * 1.2 && wrap.scrollWidth > wrap.clientWidth) {
        mode = 'h';
        return;
      }
      mode = 'v';
    }
    if (e.cancelable) e.preventDefault();
    e.stopPropagation();
    const now = performance.now();
    const dy = lastY - cy;
    const dt = Math.max(1, now - lastTime);
    lastX = cx;
    lastY = cy;
    lastTime = now;
    vel = vel * 0.4 + (dy / dt) * 0.6;
    applyScroll(dy, cx, cy);
  };

  const onEnd = () => {
    const wasV = mode === 'v';
    mode = 'ignore';
    if (!wasV) { if (smooth) settle(); return; }
    if (performance.now() - lastTime > 80) { vel = 0; settle(); return; }
    vel = Math.max(-4, Math.min(4, vel));
    if (Math.abs(vel) <= 0.08) { settle(); return; }
    let prev = performance.now();
    const stepFrame = (now: number) => {
      const dt = Math.min(32, Math.max(1, now - prev));
      prev = now;
      const ok = applyScroll(vel * dt, lastX, lastY);
      const tau = term.modes.mouseTrackingMode !== 'none' || term.buffer.active.type === 'alternate' ? 220 : 325;
      vel *= Math.exp(-dt / tau);
      if (ok && Math.abs(vel) >= 0.02) raf = requestAnimationFrame(stepFrame);
      else settle();
    };
    raf = requestAnimationFrame(stepFrame);
  };

  const onCancel = () => { mode = 'ignore'; stopMomentum(); settle(); };

  wrap.addEventListener('touchstart', onStart, { capture: true, passive: true });
  wrap.addEventListener('touchmove', onMove, { capture: true, passive: false });
  wrap.addEventListener('touchend', onEnd, { capture: true, passive: true });
  wrap.addEventListener('touchcancel', onCancel, { capture: true, passive: true });
  return () => {
    stopMomentum();
    rendered.dispose();
    wrap.removeEventListener('touchstart', onStart, true);
    wrap.removeEventListener('touchmove', onMove, true);
    wrap.removeEventListener('touchend', onEnd, true);
    wrap.removeEventListener('touchcancel', onCancel, true);
  };
}
