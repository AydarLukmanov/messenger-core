import './ui.css';

// The stack of open overlays (dialogs, menus) from this kit. The topmost one gets Escape (before any other
// key handler: this listener is added when the module loads, ahead of the components' own window listeners)
// and, for dialogs, Tab is kept inside it. Each layer returns focus to where it was when it closes.

interface Layer { el: () => HTMLElement | null; close: () => void | false; trap: boolean; restore?: boolean }
const stack: Layer[] = [];

export const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled):not([type=hidden]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** Registers an open layer; the returned function removes it and puts focus back. */
export function pushLayer(l: Layer): () => void {
  const before = document.activeElement as HTMLElement | null;
  stack.push(l);
  return () => {
    const el = l.el();
    const i = stack.indexOf(l);
    if (i >= 0) stack.splice(i, 1);
    if (l.restore === false) return;
    // only when focus is lost (on body) or still inside the closing layer: never steal it from where the user went
    setTimeout(() => {
      const a = document.activeElement;
      if (before?.isConnected && (!a || a === document.body || (el && el.contains(a)))) before.focus?.({ preventScroll: true });
    }, 0);
  };
}

/** True while any dialog or menu of this kit is open. */
export const layerOpen = () => stack.length > 0;

addEventListener('keydown', e => {
  const top = stack[stack.length - 1];
  if (!top) return;
  if (e.key === 'Escape' && !e.isComposing) {
    if (top.close() === false) return; // the layer lets Esc go on (e.g. to its own text box)
    e.preventDefault();
    e.stopImmediatePropagation();
  } else if (e.key === 'Tab' && top.trap) {
    const el = top.el();
    if (!el) return;
    const all = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(x => x.offsetParent !== null || x === document.activeElement);
    if (!all.length) { e.preventDefault(); el.focus(); return; }
    const first = all[0], last = all[all.length - 1], a = document.activeElement as HTMLElement | null;
    if (!a || !el.contains(a)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && (a === first || a === el)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && a === last) { e.preventDefault(); first.focus(); }
  }
}, true);
