// Structural sharing for lists reloaded from the server: rows that didn't change keep their old object,
// so memo()'d rows (ChatList's ChatRow) skip re-rendering, and an unchanged list keeps its old array,
// so nothing re-renders at all. Every live message event reloads /api/chats (store.ts): before this,
// each one re-rendered every chat row (2000 chats: ~90 ms per event).

function sameRow(a: object, b: object): boolean {
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    const x = (a as Record<string, unknown>)[k], y = (b as Record<string, unknown>)[k];
    if (x === y) continue;
    if (x && y && typeof x === 'object' && typeof y === 'object' && JSON.stringify(x) === JSON.stringify(y)) continue;
    return false;
  }
  return true;
}

/** next, with each row equal to the old row of the same id replaced by that old row; old itself when nothing changed. */
export function reuseRows<T extends { id: string }>(old: T[], next: T[]): T[] {
  if (!old.length) return next;
  const byId = new Map(old.map(r => [r.id, r]));
  let same = old.length === next.length;
  const out = next.map((r, i) => {
    const o = byId.get(r.id);
    if (o && sameRow(o, r)) {
      if (old[i] !== o) same = false;
      return o;
    }
    same = false;
    return r;
  });
  return same ? old : out;
}
