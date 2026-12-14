// On-screen keyboard awareness on phones: is it open and how tall, so the layout can make room.
import { isPhone, isTouch } from '../core/util';

type Listener = (open: boolean, height: number) => void;

const NON_TEXT_INPUTS = new Set(['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']);

/** True when el is a text-entry control that opens a virtual keyboard on mobile. */
export function isEditable(el: Element | null): boolean {
  if (!el) return false;
  if (el.tagName === 'TEXTAREA') return !(el as HTMLTextAreaElement).readOnly && !(el as HTMLTextAreaElement).disabled;
  if (el.tagName === 'INPUT') {
    const inp = el as HTMLInputElement;
    return !inp.readOnly && !inp.disabled && !NON_TEXT_INPUTS.has((inp.type || 'text').toLowerCase());
  }
  return (el as HTMLElement).isContentEditable === true;
}

let open = false;
let lastHeight = 0;
const listeners = new Set<Listener>();

export const isKeyboardOpen = () => open;

export function onKeyboardChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * Tracks the mobile virtual keyboard via window.visualViewport.
 * Sets html.kb-open and CSS variables (--vvh, --vvt, --kb) so the layout, modals,
 * composer, terminal, and toast stay fitted above the keyboard on iOS Safari and Android.
 */
export function startKeyboard(): () => void {
  const vv = window.visualViewport;
  if (!vv) return () => {};

  const root = document.documentElement;
  const baseline = { p: 0, l: 0 };
  let raf = 0;
  let blurTimer = 0;

  const orientKey = () => (window.innerWidth > window.innerHeight ? 'l' : 'p');

  const sync = () => {
    const zoomed = vv.scale > 1.02;
    const height = Math.round(vv.height);
    const top = Math.round(vv.offsetTop);
    const vvDiff = Math.max(0, Math.round(window.innerHeight - vv.height));
    const ok = orientKey();
    const editing = isEditable(document.activeElement);

    if (!zoomed) {
      if (!editing && vvDiff <= 40) baseline[ok] = Math.max(baseline[ok], height);
      else if (height > baseline[ok]) baseline[ok] = height;
    }

    const mobile = isTouch.matches || isPhone.matches;
    const nextOpen = !zoomed && (mobile || vvDiff > 100) && (
      vvDiff > 80 || (editing && baseline[ok] > 0 && baseline[ok] - height > 100)
    );

    if (nextOpen || (!zoomed && mobile && vvDiff > 2)) {
      root.style.setProperty('--vvh', height + 'px');
      root.style.setProperty('--vvt', top + 'px');
      root.style.setProperty('--kb', vvDiff + 'px');
    } else {
      root.style.removeProperty('--vvh');
      root.style.removeProperty('--vvt');
      root.style.removeProperty('--kb');
    }

    root.classList.toggle('kb-open', nextOpen);

    // iOS Safari scrolls the layout viewport when focusing an input near the bottom;
    // reset it so the fixed header and app frame stay pinned to the visual viewport.
    if (nextOpen && !zoomed && (window.scrollY !== 0 || vv.offsetTop !== 0) && !raf) {
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (open && vv.scale <= 1.02 && (window.scrollY !== 0 || vv.offsetTop !== 0)) {
          window.scrollTo(0, 0);
        }
      });
    }

    const changed = nextOpen !== open || (nextOpen && height !== lastHeight);
    open = nextOpen;
    lastHeight = height;
    if (changed) listeners.forEach(fn => fn(open, height));
  };

  const onFocusIn = () => { clearTimeout(blurTimer); sync(); };
  const onFocusOut = () => { clearTimeout(blurTimer); blurTimer = window.setTimeout(sync, 60); };
  const onOrient = () => { baseline.p = 0; baseline.l = 0; sync(); };

  sync();
  vv.addEventListener('resize', sync);
  vv.addEventListener('scroll', sync);
  window.addEventListener('resize', sync);
  window.addEventListener('orientationchange', onOrient);
  document.addEventListener('focusin', onFocusIn);
  document.addEventListener('focusout', onFocusOut);

  return () => {
    clearTimeout(blurTimer);
    cancelAnimationFrame(raf);
    vv.removeEventListener('resize', sync);
    vv.removeEventListener('scroll', sync);
    window.removeEventListener('resize', sync);
    window.removeEventListener('orientationchange', onOrient);
    document.removeEventListener('focusin', onFocusIn);
    document.removeEventListener('focusout', onFocusOut);
  };
}
