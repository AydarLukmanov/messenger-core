import { memo, useEffect, useRef, useState } from 'react';
import { openChat, select, setState, useStore } from '../core/store';
import type { Chat } from '../core/types';
import { netLetter, netName, netUI } from '../core/nets';
import { pluginChatRowBadges } from '../core/plugins';
import { hue, inNode, inSel, initials, multi, shortTime } from '../core/util';
import './nav.css';
import { useSpaces, pickSpace } from '../core/spaces';
import { showSpaces } from '../core/lazy';
import { ChatFilters } from './ChatFilters';
import { useGrowingWindow } from '../core/windowing';
import { AcctStrip } from '../connection/AcctStatus';
import { SearchResults } from './SearchResults';
import { LastLine, MentionMark, OnlineDot } from './ChatRowExtras';
import { refreshDrafts, startExtras } from './chatExtras';
import { ChatRowMenu, isMuted, pinnedFirst, rowMenuProps } from './ChatRowMenu';
import { Hint } from '../settings/HelpGuide';
import { usePrefs } from '../core/prefs';

// The store starts with this very array; any load from the server replaces it, so "same array" means "not loaded yet".
const INITIAL_CHATS = useStore.getState().chats;

/** Arrow keys move between chat rows; Home/End jump to the ends; ArrowUp on the first row goes back to the search box. */
function onListKey(e: React.KeyboardEvent<HTMLDivElement>) {
  const row = (e.target as HTMLElement).closest('.chat') as HTMLElement | null;
  if (!row) return;
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>('.chat')];
  const i = rows.indexOf(row);
  let next: HTMLElement | undefined;
  if (e.key === 'ArrowDown') next = rows[i + 1];
  else if (e.key === 'ArrowUp') next = i === 0 ? (document.getElementById('search') as HTMLElement) : rows[i - 1];
  else if (e.key === 'Home') next = rows[0];
  else if (e.key === 'End') next = rows[rows.length - 1];
  else return;
  e.preventDefault();
  next?.focus();
}

export function ChatList() {
  const chats = useStore(s => s.chats), accounts = useStore(s => s.accounts), sel = useStore(s => s.sel);
  const search = useStore(s => s.search), q = search.trim().toLowerCase(), openId = useStore(s => s.open?.chat.id);
  const inMain = useStore(s => s.open !== null || s.mode !== 'chats');
  const sideHidden = useStore(s => s.mode !== 'chats' && s.mode !== 'stream');
  const box = useRef<HTMLDivElement>(null), scroll = useRef(0);
  const [ticketFilter, setTicketFilter] = useState('');
  const supportInbox = !!sel.net && !!netUI(sel.net).supportInbox;
  const { id: space, match: inSpace, data } = useSpaces();
  const loaded = chats !== INITIAL_CHATS && (!space || data.revision >= 0);
  useEffect(() => { scroll.current = 0; box.current?.scrollTo(0, 0); }, [space]);
  const recentFirst = usePrefs().recentFirst; // 🕘 in the top bar: pinned chats don't go on top
  const match = (c: Chat) => !q || (c.name || '').toLowerCase().includes(q);
  // the open chat stays listed even when it no longer fits the folder (e.g. Unread, once read)
  const shown = chats.filter(c => inSpace(c) && (inSel(c, sel) || (c.id === openId && inNode(c, sel.net, sel.acct))) && match(c) && (!supportInbox || !ticketFilter || c.supportStatus === ticketFilter || (ticketFilter === 'resolved' && c.supportStatus === 'closed')));
  const limit = useGrowingWindow(box, shown.length, q + '|' + sel.net + '|' + sel.acct + '|' + sel.folder + '|' + space); // long lists render in pages (windowing.ts)
  const tag = (c: Chat) => {
    if (sel.acct || !multi(accounts, c.network)) return '';
    const a = accounts.find(x => x.id === c.account);
    return a ? a.label || a.id : c.account;
  };

  // Phone (inMain) and desktop (Agents/Drive): the list is display:none while hidden, which resets its scroll position; put it back on return.
  useEffect(() => {
    if (inMain && sideHidden) return;
    const id = requestAnimationFrame(() => { if (box.current && box.current.clientHeight && scroll.current) box.current.scrollTop = scroll.current; });
    return () => cancelAnimationFrame(id);
  }, [inMain, sideHidden]);
  const onScroll = () => { const el = box.current; if (el && el.clientHeight) scroll.current = el.scrollTop; };
  // typing / online / mentions (chatExtras.ts); drafts are re-read when the chats change or another chat opens
  useEffect(() => { startExtras(); }, []);
  useEffect(() => { refreshDrafts(); }, [chats, openId]);

  let empty: React.ReactNode = null;
  if (!shown.length) {
    const filtered = !!space || !!sel.net || sel.folder !== 'all';
    const elsewhere = q && filtered ? chats.filter(c => !c.archived && match(c)).length : 0;
    empty = !loaded ? <div className="empty nl-empty">Loading chats…</div>
      : !accounts.length ? (
        <div className="empty nl-empty">
          <div>No accounts yet</div>
          <button type="button" className="primary" onClick={() => setState({ dialog: { kind: 'add' } })}>+ Add account</button>
        </div>)
      : q ? (
        <div className="empty nl-empty nl-q">
          <div>No chats named “{search.trim()}”{filtered ? ' here' : ''}</div>
          {elsewhere > 0 && <button type="button" onClick={() => { pickSpace(''); select('', '', 'all'); }}>Show {elsewhere} across all chats</button>}
          <button type="button" onClick={() => setState({ search: '' })}>Clear search</button>
        </div>)
      : space && !sel.net && sel.folder === 'all' ? (
        <div className="empty nl-empty">
          <div>{space === 'unsorted' ? 'No unsorted chats' : 'No chats in this space outside the archive'}</div>
          {space !== 'unsorted' && <button type="button" onClick={() => showSpaces({ edit: space })}>Choose chats</button>}
          <button type="button" onClick={() => pickSpace('')}>All spaces</button>
        </div>)
      : <div className="empty nl-empty">{!chats.length ? 'No chats yet' : sel.folder === 'unread' ? 'No unread chats' : sel.folder === 'archived' ? 'No archived chats' : 'No chats here'}</div>;
  }
  return (
    <div id="chats" ref={box} onScroll={onScroll} onKeyDown={onListKey} role="list" aria-label="Chats">
      <AcctStrip />
      <ChatFilters />
      {supportInbox && <div className="cf" role="group" aria-label="Ticket status filter">
        {[['', 'All tickets'], ['in_progress', 'In work'], ['resolved', 'Done']].map(([value, label]) =>
          <button key={label} className={'cf-chip' + (ticketFilter === value ? ' on' : '')} aria-pressed={ticketFilter === value}
            onClick={() => setTicketFilter(value)}>{label}</button>)}
      </div>}
      {shown.length > 0 && <Hint id="chatmenu" />}
      {(recentFirst ? shown : pinnedFirst(shown)).slice(0, limit).map(c => <ChatRow key={c.id} c={c} on={c.id === openId} acct={tag(c)} />)}
      {empty}
      <ChatRowMenu />
      {q.length >= 2 && <SearchResults key={space ? space + ':' + data.revision : ''} q={search.trim()} sel={sel} />}
    </div>
  );
}

const ChatRow = memo(function ChatRow({ c, on, acct }: { c: Chat; on: boolean; acct: string }) {
  const name = c.name || c.id;
  const open = () => openChat(c);
  return (
    <div className={'chat' + (on ? ' on' : '') + (c.unread > 0 ? ' unread' : '')} role="listitem" tabIndex={0} aria-current={on || undefined} {...rowMenuProps(c)}
      aria-label={name + (c.unread > 0 ? `, ${c.unread} unread` : '') + ', ' + netName(c.network) + (acct ? ' · ' + acct : '')}
      onClick={open} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } }}>
      <div className="av" style={{ background: `hsl(${hue(c.id)} 40% 38%)` }} aria-hidden="true">
        {initials(c.name)}
        <span className={'net ' + c.network} title={netName(c.network)}>{netLetter(c.network)}</span>
        <OnlineDot c={c} />
      </div>
      <div className="meta">
        <div className="row">
          <span className="name" title={name}>{pluginChatRowBadges().map((Badge, i) => <Badge key={i} chat={c} />)}{name}</span>
          {isMuted(c) && <span className="ca-mute" title="Muted" aria-label="muted">🔕</span>}
          {acct && <span className="acct" title={'Account: ' + acct}>{acct}</span>}
          {c.lastTs > 0 && <span className="time" title={new Date(c.lastTs * 1000).toLocaleString()}>{shortTime(c.lastTs)}</span>}
        </div>
        <div className="row">
          <LastLine c={c} on={on} />
          <MentionMark c={c} />
          {c.pinned && !(c.unread > 0) && <span className="ca-pin" title="Pinned" aria-label="pinned">📌</span>}
          {c.unread > 0 && <span className={'badge' + (isMuted(c) ? ' ca-muted' : '')} title={c.unread + ' unread'}>{c.unread > 999 ? '999+' : c.unread}</span>}
        </div>
      </div>
    </div>
  );
});
