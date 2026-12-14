import { memo, useEffect, useRef, useState } from 'react';
import { useSpaces } from '../core/spaces';
import { api } from '../core/api';
import { getState, openChat, select, useStore } from '../core/store';
import type { Chat, Sel, StreamItem } from '../core/types';
import { netLetter, netName } from '../core/nets';
import { MEDIA_ICON, hue, initials, shortTime } from '../core/util';
import './chatlist.css';

// "Search messages" part of the chat list search: GET /api/search over every chat's stored messages
// (web_search.go), newest first, with the words highlighted. Clicking a hit opens the chat at that message.

const PAGE = 40;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A one-line piece of text around the first match, with every word of the query marked. */
export function Snippet({ text, terms }: { text: string; terms: string[] }) {
  const flat = text.replace(/\s+/g, ' ').trim();
  const words = terms.filter(Boolean);
  if (!words.length) return <>{flat}</>;
  const re = new RegExp('(' + words.map(esc).join('|') + ')', 'ig');
  const first = flat.search(re);
  let start = first > 40 ? first - 30 : 0;
  if (start > 0) { const sp = flat.lastIndexOf(' ', start + 8); if (sp > start - 10 && sp < first) start = sp + 1; }
  const piece = (start > 0 ? '…' : '') + flat.slice(start, start + 220);
  return <>{piece.split(re).map((p, i) => (i % 2 ? <mark key={i}>{p}</mark> : p))}</>;
}

export function SearchResults({ q, sel }: { q: string; sel: Sel }) {
  const [items, setItems] = useState<StreamItem[]>([]);
  const [state, setStateL] = useState<'idle' | 'loading' | 'more' | 'done' | 'error'>('idle');
  const [err, setErr] = useState('');
  const gen = useRef(0);
  const { id: space, options } = useSpaces();
  const scoped = !!sel.net;
  const params = (before?: StreamItem) => {
    const p = new URLSearchParams({ q, limit: String(PAGE) });
    if (space) p.set('space', space);
    if (sel.net) p.set('network', sel.net);
    if (sel.acct) p.set('account', sel.acct);
    if (before) { p.set('before', String(before.ts)); p.set('beforeSeq', String(before.seq)); }
    return '/api/search?' + p;
  };

  useEffect(() => {
    const my = ++gen.current;
    setItems([]);
    if (q.trim().length < 2) { setStateL('idle'); return; }
    setStateL('loading');
    const t = window.setTimeout(() => {
      api<StreamItem[]>(params()).then(r => {
        if (my !== gen.current) return;
        setItems(r || []);
        setStateL((r || []).length < PAGE ? 'done' : 'more');
      }).catch(e => { if (my === gen.current) { setErr(e instanceof Error ? e.message : String(e)); setStateL('error'); } });
    }, 250);
    return () => clearTimeout(t);
  }, [q, sel.net, sel.acct, space]); // eslint-disable-line react-hooks/exhaustive-deps

  const more = () => {
    const my = gen.current, last = items[items.length - 1];
    if (!last) return;
    setStateL('loading');
    api<StreamItem[]>(params(last)).then(r => {
      if (my !== gen.current) return;
      setItems(xs => [...xs, ...(r || [])]);
      setStateL((r || []).length < PAGE ? 'done' : 'more');
    }).catch(e => { if (my === gen.current) { setErr(e instanceof Error ? e.message : String(e)); setStateL('error'); } });
  };

  if (state === 'idle') return null;
  const terms = q.trim().split(/\s+/);
  const scope = [space && options.find(s => s.id === space)?.name, scoped && netName(sel.net)].filter(Boolean).join(' · ');
  const where = scope ? ' in ' + scope : '';
  return (
    <div className="sr" role="group" aria-label="Messages found">
      <div className="sr-head">
        <span>Messages{where}</span>
        {items.length > 0 && <span className="sr-ct">{items.length}{state === 'more' ? '+' : ''}</span>}
        {scoped && <button type="button" className="sr-all" title="Search the messages of every messenger" onClick={() => select('', '', sel.folder)}>All messengers</button>}
      </div>
      {items.map(it => <Hit key={it.chatId + '/' + it.id} it={it} terms={terms} />)}
      {state === 'loading' && <div className="sr-note">Searching…</div>}
      {state === 'error' && <div className="sr-note sr-err">Search failed: {err}</div>}
      {state === 'done' && !items.length && <div className="sr-note">No messages with “{q.trim()}”{where}</div>}
      {state === 'more' && <button type="button" className="sr-more" onClick={more}>More results</button>}
    </div>
  );
}

const Hit = memo(function Hit({ it, terms }: { it: StreamItem; terms: string[] }) {
  const on = useStore(s => s.open?.jump?.id === it.id && s.open?.chat.id === it.chatId);
  const open = () => {
    const c: Chat = getState().chats.find(x => x.id === it.chatId)
      || { id: it.chatId, name: it.chatName, network: it.network, account: it.account, isGroup: it.isGroup, isForum: it.isForum, lastText: '', lastTs: 0, unread: 0 };
    openChat(c, c.isForum && it.topic ? it.topic : 0, 'Topic', { ts: it.ts, id: it.id });
  };
  const name = it.chatName || it.chatId;
  const who = it.fromMe ? 'You' : it.isGroup ? it.sender : '';
  const text = it.text || it.fileName || '';
  return (
    <div className={'chat sr-hit' + (on ? ' on' : '')} role="listitem" tabIndex={0} aria-label={'Message in ' + name + ': ' + text.slice(0, 80)}
      onClick={open} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } }}>
      <div className="av" style={{ background: `hsl(${hue(it.chatId)} 40% 38%)` }} aria-hidden="true">
        {initials(it.chatName)}
        <span className={'net ' + it.network} title={netName(it.network)}>{netLetter(it.network)}</span>
      </div>
      <div className="meta">
        <div className="row">
          <span className="name" title={name}>{name}</span>
          <span className="time" title={new Date(it.ts * 1000).toLocaleString()}>{shortTime(it.ts)}</span>
        </div>
        <div className="row">
          <span className="last sr-snip">
            {who && <b>{who}: </b>}{it.media ? MEDIA_ICON[it.media] + ' ' : ''}<Snippet text={text} terms={terms} />
          </span>
        </div>
      </div>
    </div>
  );
});
