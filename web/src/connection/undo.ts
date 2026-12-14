import { toast } from '../core/store';

// Actions behind an Undo toast: the change shows on screen at once, but its network call waits a few
// seconds so Undo can still cancel it (archive, delete chat: chatUndo.ts). Leaving the page sends what is
// still waiting right away (beacon), so nothing is silently dropped. Uses the shared toast (ui/toast.tsx);
// if another toast replaces it, the action still goes through on time.

interface Pending { commit: () => void; beacon?: () => void }
const pending = new Map<number, Pending>();
let next = 0;
export const UNDO_MS = 5000;

/** Shows label with an Undo button; runs commit after ms unless Undo was pressed (then undo runs instead). */
export function withUndo(label: string, commit: () => void, undo: () => void, beacon?: () => void, ms = UNDO_MS) {
  const id = ++next;
  pending.set(id, { commit, beacon });
  const timer = window.setTimeout(() => { if (pending.delete(id)) commit(); }, ms);
  toast(label, { ms, action: { label: 'Undo', run: () => { if (!pending.delete(id)) return; clearTimeout(timer); undo(); } } });
}

addEventListener('pagehide', () => {
  for (const [id, p] of pending) { pending.delete(id); (p.beacon || p.commit)(); }
});
