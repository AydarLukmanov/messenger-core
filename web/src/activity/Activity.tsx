import { memo, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import { api } from '../core/api';
import { go, goAgentSession } from '../core/router';
import { errToast, getState, onEvent, openChat, setState, useStore } from '../core/store';
import type { Chat, Interaction, Place } from '../core/types';
import { netLetter, netOfChatId } from '../core/nets';
import { MEDIA_ICON, clock, dayKey, dayLabel, hue, shortTime } from '../core/util';
import './stream.css';

// Activity: the stream of your own interactions (interactions.go), newest first, beside the Stream of
// messages. "Recent" on top are the places you went or acted in: one click goes back there. Every row
// jumps to where it happened (the chat at that message, the agent, the Drive folder…).

type Filter = '' | 'cmd' | 'ui';
const PAGE = 200;

/** How a log entry reads: an icon, a verb, where, and what. */
export function describe(it: Interaction): { icon: string; verb: string; where: string; what: string; cls: string } {
  const d = it.data || {};
  const where = it.chatName || (it.chatId ? it.chatId : '') || d.title || d.path || '';
  const msg = (it.msgMedia ? MEDIA_ICON[it.msgMedia] + ' ' : '') + (it.msgText || '').replace(/\s+/g, ' ');
  const failed = it.origin === 'cmd' && (it.status || 0) >= 400;
  const r = (icon: string, verb: string, w = where, what = '', cls = '') => ({ icon, verb, where: w, what, cls: failed ? 'fail' : cls });
  switch (it.kind) {
    case 'nav.chats': return it.chatId ? r('→', 'Opened', where) : r('☰', 'Chat list', '');
    case 'nav.stream': return r('≋', 'Stream', '');
    case 'nav.activity': return r('⟲', 'Activity', '');
    case 'nav.projects': return r('◫', 'Projects', '');
    case 'nav.agents': return r('▣', 'Agents', String(d.where || d.title || '').replace(/^Agent /, ''), d.agent ? String(d.agent) + (d.sessionId ? ' · ' + String(d.sessionId).slice(0, 8) : '') : '');
    case 'nav.drive': return r('▤', 'Drive', String(d.title || '').replace(/^Drive( · )?/, ''));
    case 'nav.usage': return r('◴', 'Subscriptions', '');
    case 'nav.meds': return r('℞', 'Meds', '');
    case 'nav.dictations': return r('🗣', 'Dictations', '');
    case 'nav.outgoing': return r('⇪', 'Outgoing', '');
    case 'outgoing.send': return r('↗', 'Approved and sent', where, msg, 'act');
    case 'outgoing.discard': return r('✕', 'Discarded a queued message', '', '', 'act');
    case 'outgoing.edit': return r('✎', 'Edited a queued message', '', '', 'act');
    case 'message.send': return r('↗', 'Sent', where, msg, 'act');
    case 'message.sticker': return r('↗', 'Sticker', where, msg, 'act');
    case 'message.edit': return r('✎', 'Edited', where, msg, 'act');
    case 'message.react': return r(String(d.emoji || '☺'), 'Reacted', where, msg, 'act');
    case 'chat.read': return r('✓', 'Marked read', where);
    case 'account.add': return r('⚙', 'Added account', String(d.account || ''), '', 'act');
    case 'account.remove': return r('⚙', 'Removed account', String(d.account || ''), '', 'act');
    case 'search': return r('⌕', 'Searched', '', '"' + d.q + '"');
    case 'agent.run': return r('▶', 'Started', String(d.terminal || 'terminal'), String(d.task || ''), 'act');
    case 'agent.resume': return r('↻', 'Resumed', String(d.where || d.terminal || 'agent'), String(d.agent || '') + (d.sessionId ? ' · ' + String(d.sessionId).slice(0, 8) : ''), 'act');
    case 'agent.interrupt': return r('■', 'Interrupted', String(d.terminal || ''), '', 'act');
    case 'agent.kill': return r('✕', 'Ended', String(d.terminal || ''), '', 'act');
    case 'app.hide': return r('◌', 'Left the app', '');
    case 'app.show': return r('●', 'Came back', '');
  }
  if (it.kind.startsWith('projects/tasks/') && d.ref) return r('◫', 'Task ' + it.kind.split('/').pop(), '#' + d.ref, '', 'act');
  if (it.kind.startsWith('nav.')) { const v = it.kind.slice(4); return r('→', v.charAt(0).toUpperCase() + v.slice(1), String(d.title || '')); }
  const k = it.kind.replace(/^drive\//, 'drive ').replace(/[/{}]+/g, ' ').trim();
  return r(it.origin === 'cmd' ? '⚡' : '·', k, where, '', it.origin === 'cmd' ? 'act' : '');
}

/** Go where a log entry happened. back: how the chat's ‹ returns. */
export function jumpTo(it: { ts?: number; chatId?: string; msgId?: string; topic?: number; chatName?: string; network?: Chat['network']; data?: Record<string, unknown> }, back?: { label: string; fn: () => void }) {
  if (it.chatId) {
    const c: Chat = getState().chats.find(x => x.id === it.chatId)
      || { id: it.chatId, name: it.chatName || it.chatId, network: it.network || netOfChatId(getState().accounts, it.chatId) || '', account: it.chatId.split(':')[0], isGroup: false, lastText: '', lastTs: 0, unread: 0 };
    const topic = it.topic || (c.isForum ? -1 : 0);
    if (it.msgId) openChat(c, topic, 'Topic', { id: it.msgId, backLabel: back?.label, back: back?.fn });
    else openChat(c, topic);
    return;
  }
  const d = it.data;
  if (typeof d?.sessionId === 'string' && d.sessionId && typeof d?.agent === 'string' && d.agent) {
    goAgentSession({
      agent: d.agent,
      sessionId: d.sessionId,
      cwd: typeof d.cwd === 'string' ? d.cwd : undefined,
      machine: typeof d.machine === 'string' ? d.machine : undefined,
      terminal: typeof d.terminal === 'string' ? d.terminal : undefined,
      where: typeof d.where === 'string' ? d.where : undefined,
      lastTs: it.ts,
    });
    return;
  }
  const p = d?.path;
  if (typeof p === 'string' && p) go(p);
}

const device = (d?: string) => (!d ? '' : d.startsWith('phone') ? '📱' : d.startsWith('tablet') ? '▭' : '🖥');
const dur = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? s + 's' : s < 3600 ? Math.round(s / 60) + 'm' : Math.floor(s / 3600) + 'h ' + Math.round((s % 3600) / 60) + 'm';
};
// noise: leaving/returning to the app (long breaks show as "quiet" gaps), opening Go to… (the place it led to is its own row), opening this view
const hidden = (it: Interaction) => it.kind.startsWith('app.') || it.kind.startsWith('jump.') || it.kind === 'nav.activity';

export function Activity({ visible }: { visible: boolean }) {
  const rawSearch = useStore(s => s.search).trim(), search = rawSearch.toLowerCase();
  const [filter, setFilter] = useState<Filter>('');
  const list = useRef({ items: [] as Interaction[], seqs: new Set<number>(), done: false, busy: false, gen: 0, shown: null as string | null }).current;
  const [version, redraw] = useReducer((n: number) => n + 1, 0);
  const [places, setPlaces] = useState<Place[] | null>(null);
  const box = useRef<HTMLDivElement>(null);

  const loadMore = async () => {
    if (list.busy || list.done) return;
    list.busy = true;
    const gen = list.gen, p = new URLSearchParams({ limit: String(PAGE) });
    if (filter) p.set('origin', filter);
    const last = list.items.at(-1);
    if (last) p.set('before', String(last.seq));
    const page = await api<Interaction[]>('/api/interactions?' + p).catch(e => { errToast('Activity: ')(e); return null; });
    if (gen !== list.gen) return;
    list.busy = false;
    if (!page) return;
    if (page.length < PAGE) list.done = true;
    for (const it of page) if (!list.seqs.has(it.seq)) { list.seqs.add(it.seq); list.items.push(it); }
    redraw();
  };
  const loadPlaces = () => api<Place[]>('/api/places?limit=24').then(setPlaces, () => setPlaces([]));

  useEffect(() => {
    if (!visible) return;
    loadPlaces();
    if (list.shown === filter) return;
    list.shown = filter;
    Object.assign(list, { items: [], seqs: new Set(), done: false, busy: false, gen: list.gen + 1 });
    redraw();
    loadMore().then(() => { if (box.current) box.current.scrollTop = 0; });
  }, [visible, filter]);

  // live: new entries go on top; places refresh (a little later, batched)
  const placesTimer = useRef(0);
  useEffect(() => onEvent(ev => {
    if (ev.type !== 'interaction') return;
    const it = ev.data;
    if (list.seqs.has(it.seq) || (filter && it.origin !== filter)) return;
    // the live event has no read-model fields: fill them from what the app knows
    const c = it.chatId ? getState().chats.find(x => x.id === it.chatId) : undefined;
    list.seqs.add(it.seq);
    list.items.unshift({ ...it, chatName: c?.name, network: c?.network });
    redraw();
    if (visible) { clearTimeout(placesTimer.current); placesTimer.current = window.setTimeout(loadPlaces, 1500); }
  }), [filter, visible]);

  const rows = useMemo(() => {
    const out: ReactNode[] = [];
    let prev: Interaction | undefined;
    // time spent at a place = prevMs of the next (newer) navigation in the same tab
    const stay = new Map<number, number>();
    const nextNav = new Map<string, Interaction>(); // session → newer nav seen so far (walking newest → oldest)
    for (const it of list.items) {
      if (!it.kind.startsWith('nav.')) continue;
      const n = nextNav.get(it.session || '');
      if (n && n.data?.prev === it.data?.path && n.data?.prevMs) stay.set(it.seq, n.data.prevMs);
      nextNav.set(it.session || '', it);
    }
    for (const it of list.items) {
      if (hidden(it)) continue;
      const d = describe(it);
      if (search && ![d.verb, d.where, d.what].some(s => s.toLowerCase().includes(search))) continue;
      const ts = it.ts / 1000;
      if (!prev || dayKey(prev.ts / 1000) !== dayKey(ts)) out.push(<div key={'day ' + it.seq} className="sday">{dayLabel(ts, true)}</div>);
      else if (prev.ts - it.ts >= 3600_000) out.push(<div key={'gap ' + it.seq} className="sgap">· · ·  {dur(prev.ts - it.ts)} quiet</div>);
      out.push(<Row key={it.seq} it={it} d={d} stay={stay.get(it.seq)} />);
      prev = it;
    }
    return out;
  }, [version, search]);

  return (
    <>
      <div id="head">
        <span>Activity</span>
        <div className="seg">
          {([['', 'All', 'Everything you did'], ['cmd', '⚡ Actions', 'What changed something: sent, edited, reacted, accounts, agents'], ['ui', '→ Navigation', 'Where you went: chats and views you opened, searches']] as [Filter, string, string][]).map(([v, l, t]) =>
            <button key={v} type="button" title={t} aria-pressed={v === filter} className={v === filter ? 'on' : ''} onClick={() => setFilter(v)}>{l}</button>)}
        </div>
        <span className="grow" />
      </div>
      <div id="activity">
        {places && places.length > 0 && <Places places={places} />}
        <div id="alist" ref={box} onScroll={e => { const b = e.currentTarget; if (b.scrollHeight - b.scrollTop - b.clientHeight < 400) loadMore(); }}>
          {rows.length ? rows : (
            <div className="empty" role="status">
              {!list.items.length && !list.done ? 'Loading…'
                : rawSearch ? <>Nothing {list.done ? '' : 'loaded '}matches “{rawSearch}”</>
                  : list.done ? (filter === 'cmd' ? 'No actions yet: messages you send, edit or react to show up here' : filter === 'ui' ? 'No navigation yet: the chats and views you open show up here' : 'Nothing yet: what you do in the app shows up here')
                    : 'Nothing here yet'}
            </div>
          )}
          {(list.items.length > 0 || list.done) && (list.done
            ? rows.length > 0 && <div className="send">Start of your activity</div>
            : <div className="send"><button type="button" className="slink" onClick={() => loadMore()}>{rawSearch ? 'Search older activity' : 'Load older activity'}</button></div>)}
        </div>
      </div>
    </>
  );
}

const backToActivity = { label: 'Back to activity', fn: () => setState({ mode: 'activity' }) };

const Row = memo(function Row({ it, d, stay }: { it: Interaction; d: ReturnType<typeof describe>; stay?: number }) {
  const ts = it.ts / 1000;
  const color = it.chatId ? { color: `hsl(${hue(it.chatId)} 55% var(--cn-l))` } : undefined;
  const jumpable = !!it.chatId || typeof it.data?.path === 'string';
  return (
    <div className={`al ${it.origin} ${d.cls}${jumpable ? '' : ' nojump'}`} onClick={jumpable ? () => jumpTo(it, backToActivity) : undefined}
      tabIndex={jumpable ? 0 : undefined} onKeyDown={jumpable ? e => { if (e.key === 'Enter') jumpTo(it, backToActivity); } : undefined}
      title={new Date(it.ts).toLocaleString() + (it.device ? ' · ' + it.device : '') + (it.status && it.status >= 400 ? ' · failed (' + it.status + ')' : '') + (it.ms && it.origin === 'cmd' ? ' · ' + it.ms + ' ms' : '')}>
      <span className="tm">{clock(ts)}</span>
      <span className="dv" title={it.device}>{device(it.device)}</span>
      <span className="ai">{d.icon}</span>
      <span className="vb">{d.verb}</span>
      <span className="cn" style={color}>{it.network && <span className={'nd ' + it.network}>{netLetter(it.network)}</span>}{d.where || <span className="vbm">{d.verb}</span>}</span>
      <span className="tx">{d.what}{stay ? <span className="stay"> · {dur(stay)}</span> : null}{d.cls === 'fail' && <span className="bad"> · failed</span>}</span>
    </div>
  );
});

const PLACE_ICON: Record<string, string> = { chats: '→', stream: '≋', agents: '▣', drive: '▤' };

function Places({ places }: { places: Place[] }) {
  return (
    <div id="places" role="navigation" aria-label="Recent places" title="Where you were recently: click to go back">
      <span className="plh">Recent</span>
      {places.map(p => {
        const name = p.chatName || (p.title || p.path).replace(/^Agent /, '') || p.path;
        return (
          <button key={p.path} type="button" className="pl" title={`${p.title || p.path}${p.sessionId ? ' · ' + p.agent + ' ' + p.sessionId.slice(0, 8) : ''}\n${p.visits} visits · ${p.actions} actions · last ${new Date(p.last).toLocaleString()}`}
            onClick={() => (p.chatId && p.path.startsWith('/chat/')
              ? jumpTo({ chatId: p.chatId, chatName: p.chatName, network: p.network, data: { path: p.path } })
              : p.sessionId && p.agent
                ? goAgentSession({ agent: p.agent, sessionId: p.sessionId, cwd: p.cwd, machine: p.machine, terminal: p.terminal, where: (p.title || '').replace(/^Agent /, '') || undefined, lastTs: p.last })
                : go(p.path))}>
            {p.network ? <span className={'nd ' + p.network}>{netLetter(p.network)}</span> : <span className="pi">{PLACE_ICON[p.kind] || '·'}</span>}
            <span className="pname" style={p.chatId ? { color: `hsl(${hue(p.chatId)} 55% var(--cn-l))` } : undefined}>{name}</span>
            <span className="pt">{shortTime(p.last / 1000)}</span>
          </button>
        );
      })}
    </div>
  );
}
