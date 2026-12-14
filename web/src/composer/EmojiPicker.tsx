import { useEffect, useMemo, useRef, useState } from 'react';
import { EMOJI_CATS } from './emojiData';
import { isTouch } from '../core/util';

// The composer's emoji picker: tabs by category, search by name, recently used first.

const RECENT_KEY = 'emoji:recent';
const parsed = EMOJI_CATS.map(([name, icon, list]) => ({
  name, icon,
  items: list.split('|').map(e => { const i = e.indexOf(' '); return { e: e.slice(0, i), k: e.slice(i + 1) }; }),
}));

export function recentEmojis(): string[] {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); } catch { return []; }
}
export function rememberEmoji(e: string) {
  const r = [e, ...recentEmojis().filter(x => x !== e)].slice(0, 32);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(r)); } catch { /* private mode */ }
}

export function EmojiPicker({ onPick, onClose }: { onPick: (e: string) => void; onClose: () => void }) {
  const [q, setQ] = useState('');
  const recent = useMemo(recentEmojis, []);
  const [tab, setTab] = useState(recent.length ? -1 : 0);
  const root = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => { if (!isTouch.matches) search.current?.focus(); }, []);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target as Element;
      if (root.current && !root.current.contains(t) && !t.closest?.('#emojibtn')) onClose();
    };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); } };
    addEventListener('pointerdown', down, true);
    addEventListener('keydown', key, true);
    return () => { removeEventListener('pointerdown', down, true); removeEventListener('keydown', key, true); };
  }, [onClose]);

  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = words.length
    ? parsed.flatMap(c => c.items).filter((it, i, all) => words.every(w => it.k.split(' ').some(k => k.startsWith(w))) && all.findIndex(x => x.e === it.e) === i).map(it => it.e)
    : tab === -1 ? recent : parsed[tab].items.map(it => it.e);
  const names = useMemo(() => new Map(parsed.flatMap(c => c.items).map(it => [it.e, it.k.split(' ')[0]])), []);
  const pick = (e: string) => { rememberEmoji(e); onPick(e); };

  return (
    <div className="ep" ref={root} role="dialog" aria-label="Emoji">
      <input ref={search} className="ep-search" type="search" placeholder="Search emoji" value={q} onChange={e => setQ(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && shown[0]) { e.preventDefault(); pick(shown[0]); } }} />
      {!words.length && <div className="ep-tabs" role="tablist">
        {recent.length > 0 && <button type="button" role="tab" aria-selected={tab === -1} className={tab === -1 ? 'on' : ''} title="Recent" onClick={() => setTab(-1)}>🕘</button>}
        {parsed.map((c, i) => <button type="button" role="tab" key={c.name} aria-selected={tab === i} className={tab === i ? 'on' : ''} title={c.name} onClick={() => setTab(i)}>{c.icon}</button>)}
      </div>}
      <div className="ep-grid">
        {shown.map(e => <button type="button" key={e} title={names.get(e)} onMouseDown={ev => ev.preventDefault()} onClick={() => pick(e)}>{e}</button>)}
        {!shown.length && <div className="ep-none">No emoji found</div>}
      </div>
    </div>
  );
}
