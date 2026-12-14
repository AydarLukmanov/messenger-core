import { useEffect, useRef, useState } from 'react';
import { api } from '../core/api';
import { useStore } from '../core/store';
import type { Chat, Network } from '../core/types';
import type { Contact } from '../chat/NewChat';
import { netName } from '../core/nets';
import { hue, initials } from '../core/util';
import './mentioncontacts.css';

// @mention of a person from any messenger in the new-task form (Projects.tsx): typing "@name" in the
// title or notes, or the @ button (opens the same list with a search box), lists matching chats you
// already have (the chat list) and contacts (GET /api/contacts → each network's ContactSource, web/contacts.go).
// A pick inserts "@Name (Telegram @user)" / "@Name (WhatsApp +phone)" / "@Name (Gmail)": readable in the
// task, and enough for an agent to find the person with `msg chats <name> --net <network>`.

interface Row { key: string; name: string; network: Network; detail?: string; isGroup?: boolean }

const fromChat = (c: Chat): Row => ({ key: c.id, name: c.name || c.id, network: c.network, isGroup: c.isGroup });
const fromContact = (c: Contact): Row => ({ key: c.chatId || c.account + ':' + c.id, name: c.name, network: c.network, detail: c.detail, isGroup: c.isGroup });

/** What a pick inserts. */
function mentionText(r: Row) {
  const parts = (r.detail || '').split(' · ');
  const handle = parts.find(p => /^@\w{3,}$/.test(p)) || parts.find(p => /^\+\d{6,15}$/.test(p)) || parts.find(p => /@.+\./.test(p));
  return '@' + r.name + ' (' + netName(r.network) + (handle ? ' ' + handle : '') + ')';
}

interface Query { start: number; end: number; q: string }
// "@que|" right before the caret, at the start or after a space/newline/bracket
function queryAt(text: string, caret: number): Query | null {
  const m = /(^|[\s(])@([\p{L}\p{N}_.+-]{0,32}(?: [\p{L}\p{N}_.+-]{0,32})?)$/u.exec(text.slice(0, caret));
  return m ? { start: caret - m[2].length - 1, end: caret, q: m[2] } : null;
}

/** Chats and contacts matching q: chats first, contacts from the networks after a short pause. */
function useResults(q: string | null) {
  const chats = useStore(s => s.chats);
  const [found, setFound] = useState<{ q: string; list: Contact[] } | null>(null);
  const ql = (q || '').trim().toLowerCase();
  useEffect(() => {
    if (q === null || ql.length < 2) return;
    let stale = false;
    const t = window.setTimeout(() => {
      api<{ contacts: Contact[] }>('/api/contacts?' + new URLSearchParams({ q: ql }))
        .then(r => { if (!stale) setFound({ q: ql, list: r.contacts || [] }); }, () => { if (!stale) setFound({ q: ql, list: [] }); });
    }, 300);
    return () => { stale = true; clearTimeout(t); };
  }, [q === null, ql]);
  if (q === null) return { rows: [], loading: false };
  const words = (n: string) => n.toLowerCase().split(/\s+/);
  const chatRows = chats
    .filter(c => !ql || words(c.name || '').some(w => w.startsWith(ql)) || (c.name || '').toLowerCase().startsWith(ql) || (ql.length > 2 && (c.name || '').toLowerCase().includes(ql)))
    .slice(0, ql ? 8 : 6).map(fromChat);
  const seen = new Set(chatRows.map(r => r.key));
  const contactRows = found && found.q === ql ? found.list.map(fromContact).filter(r => !seen.has(r.key) && (seen.add(r.key), true)).slice(0, 8) : [];
  return { rows: [...chatRows, ...contactRows], loading: ql.length >= 2 && (!found || found.q !== ql) };
}

/** One text field (title or notes) of the new-task form; returns the popup, the key handler and a picker opener. */
export function useContactMention(field: React.RefObject<HTMLTextAreaElement | null>, text: string, setText: (s: string) => void) {
  const [query, setQuery] = useState<Query | null>(null);
  const [search, setSearch] = useState<string | null>(null); // @ button: its own search box
  const [sel, setSel] = useState(0);
  const dismissed = useRef(-1);
  const caret = useRef<number | null>(null);
  const { rows, loading } = useResults(search ?? (query ? query.q : null));
  useEffect(() => setSel(0), [query?.q, search, rows.length]);

  const update = () => {
    const t = field.current;
    if (!t || t.selectionStart !== t.selectionEnd || search !== null) return setQuery(null);
    const q = queryAt(t.value, t.selectionStart);
    setQuery(q && q.start !== dismissed.current ? q : null);
  };
  useEffect(update, [text]);

  const insertAt = (start: number, end: number, ins: string) => {
    const next = text.slice(0, start) + ins + ' ' + text.slice(end);
    setText(next);
    const pos = start + ins.length + 1;
    requestAnimationFrame(() => { const t = field.current; if (t) { t.focus(); t.setSelectionRange(pos, pos); } });
  };
  const pick = (r: Row) => {
    const ins = mentionText(r);
    if (search !== null) {
      const at = Math.min(caret.current ?? text.length, text.length);
      const pad = at > 0 && !/\s$/.test(text.slice(0, at)) ? ' ' : '';
      insertAt(at, at, pad + ins);
      setSearch(null);
    } else if (query) {
      insertAt(query.start, query.end, ins);
      setQuery(null);
    }
  };
  const close = () => {
    if (search !== null) { setSearch(null); requestAnimationFrame(() => field.current?.focus()); }
    else if (query) { dismissed.current = query.start; setQuery(null); }
  };
  /** Call first in the field's keydown; true when the list used the key. */
  const onKeyDown = (e: React.KeyboardEvent): boolean => {
    if (!query && search === null) return false;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return true; }
    if (!rows.length) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setSel(s => (s + (e.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length); return true; }
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.nativeEvent.isComposing) { e.preventDefault(); e.stopPropagation(); pick(rows[Math.min(sel, rows.length - 1)]); return true; }
    return false;
  };
  /** The @ button: a search box over the list; the pick goes where the caret was. */
  const openPicker = () => {
    const t = field.current;
    caret.current = t && document.activeElement === t ? t.selectionStart : text.length;
    setQuery(null);
    setSearch('');
  };

  const open = search !== null || (query !== null && (rows.length > 0 || loading));
  const popup = open ? (
    <div className="mc-pop" role="dialog" aria-label="Mention someone">
      {search !== null && (
        <input className="mc-search" autoFocus placeholder="Mention someone: name, @username, phone…" aria-label="Search people"
          value={search} onChange={e => setSearch(e.target.value)} onKeyDown={e => { if (!onKeyDown(e) && e.key === 'Enter') e.preventDefault(); }} onBlur={() => setTimeout(() => setSearch(s => (s === null ? s : null)), 150)} />
      )}
      <div role="listbox">
        {rows.map((r, i) => (
          <div key={r.key + i} role="option" aria-selected={i === sel} className={'mc-item' + (i === sel ? ' on' : '')} title={'Inserts ' + mentionText(r)}
            onMouseDown={e => { e.preventDefault(); pick(r); }} onMouseEnter={() => setSel(i)}>
            <span className="mc-av" style={{ background: `hsl(${hue(r.name)} 45% 40%)` }}>{initials(r.name)}</span>
            <span className="mc-name">{r.name}{r.isGroup ? ' 👥' : ''}</span>
            <span className="mc-detail">{[r.detail?.split(' · ')[0], netName(r.network)].filter(Boolean).join(' · ')}</span>
          </div>
        ))}
        {loading && <div className="mc-note">Searching contacts…</div>}
        {!loading && !rows.length && <div className="mc-note">{(search ?? '').trim() ? 'Nobody found' : 'Type a name'}</div>}
      </div>
    </div>
  ) : null;
  return { popup, onKeyDown, update, openPicker, open };
}
