import { netUI } from '../core/nets';
import type { Network } from '../core/types';

// Text formatting in the composer: ⌘B / ⌘I / ⌘⇧X / ⌘⇧M / ⌘⇧P wrap the selection in markers
// declared by each network plugin in driver.UI.format.

export type Fmt = 'bold' | 'italic' | 'strike' | 'code' | 'spoiler';

function marksOf(net: Network): Partial<Record<Fmt, string>> | undefined {
  return netUI(net).format as Partial<Record<Fmt, string>> | undefined;
}

export const canFormat = (net: Network) => {
  const m = marksOf(net);
  return !!m && Object.keys(m).length > 0;
};
export const formatsOf = (net: Network) => Object.keys(marksOf(net) || {}) as Fmt[];

/** The format a key press asks for, if any (⌘/Ctrl+B, I, Shift+X, Shift+M, Shift+P). */
export function formatKey(e: React.KeyboardEvent, net: Network): Fmt | null {
  const m = marksOf(net);
  if (!(e.metaKey || e.ctrlKey) || e.altKey || !m) return null;
  const k = e.key.toLowerCase();
  const f: Fmt | null = !e.shiftKey ? (k === 'b' ? 'bold' : k === 'i' ? 'italic' : null)
    : k === 'x' ? 'strike' : k === 'm' ? 'code' : k === 'p' ? 'spoiler' : null;
  return f && m[f] ? f : null;
}

/** Wraps (or unwraps, when already wrapped) the selection of t; returns the new text, or null. */
export function applyFormat(t: HTMLTextAreaElement, net: Network, f: Fmt): { text: string; start: number; end: number } | null {
  const mk = marksOf(net)?.[f];
  if (!mk) return null;
  const v = t.value;
  let s = t.selectionStart, e = t.selectionEnd;
  // keep spaces at the edges of the selection outside the markers
  while (s < e && /\s/.test(v[s])) s++;
  while (e > s && /\s/.test(v[e - 1])) e--;
  const n = mk.length;
  if (s >= n && v.slice(s - n, s) === mk && v.slice(e, e + n) === mk) // unwrap
    return { text: v.slice(0, s - n) + v.slice(s, e) + v.slice(e + n), start: s - n, end: e - n };
  const sel = v.slice(s, e);
  if (sel.length > 2 * n && sel.startsWith(mk) && sel.endsWith(mk))
    return { text: v.slice(0, s) + sel.slice(n, -n) + v.slice(e), start: s, end: e - 2 * n };
  return { text: v.slice(0, s) + mk + sel + mk + v.slice(e), start: s + n, end: e + n };
}

export const FORMAT_LABEL: Record<Fmt, [string, string]> = {
  bold: ['B', 'Bold'], italic: ['I', 'Italic'], strike: ['S', 'Strikethrough'], code: ['</>', 'Monospace'], spoiler: ['▒', 'Spoiler'],
};
export const formatShortcut = (mod: string, f: Fmt) =>
  ({ bold: mod + 'B', italic: mod + 'I', strike: mod + '⇧X', code: mod + '⇧M', spoiler: mod + '⇧P' })[f];
