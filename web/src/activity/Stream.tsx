// Stream view: every chat's messages in one timeline, with the timeline strip.
import { memo, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import { useSpaces } from '../core/spaces';
import { SpaceBar } from '../chatlist/SpaceBar';
import { api, chatURL } from '../core/api';
import { describe, jumpTo } from './Activity';
import { errToast, getState, onEvent, openChat, setState, useStore } from '../core/store';
import { onReconnect } from '../connection/connection';
import type { Chat, Interaction, Sel, StreamItem, Tick } from '../core/types';
import { isMailNet, netIds, netLetter, netName } from '../core/nets';
import { MEDIA_ICON, acctName, clock, dayKey, hue, inSel } from '../core/util';
import './stream.css';
import { usePhone } from '../phone/gestures';

type Dir = '' | 'in' | 'out';
type Item = StreamItem & { live?: boolean }; // live: arrived while watching, flashes once
const ARROW = { in: '↙', out: '↗' };
const DAY = 86400, PAGE = 200;
const now = () => Date.now() / 1000;
const keyOf = (it: { chatId: string; id: string }) => it.chatId + '\n' + it.id;
// "Me": your own interactions (Activity.tsx) woven into the stream. Sends are already there as outgoing
// messages; coming back to the app and opening this view are noise.
const meShown = (it: Interaction) => !['message.send', 'message.sticker', 'nav.activity', 'nav.stream'].includes(it.kind) && !it.kind.startsWith('app.') && !it.kind.startsWith('jump.');
const dayStr = (ts: number) => { const d = new Date(ts * 1000); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
// day headers: "Today" / "Yesterday" up front; the year only when it isn't this year
const dayParts = (ts: number) => {
  const d = new Date(ts * 1000), t = new Date(), y = new Date(); y.setDate(t.getDate() - 1);
  const full = d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: d.getFullYear() !== t.getFullYear() ? 'numeric' : undefined });
  const rel = d.toDateString() === t.toDateString() ? 'Today' : d.toDateString() === y.toDateString() ? 'Yesterday' : '';
  return { rel, full };
};
const DayHead = ({ ts }: { ts: number }) => { const { rel, full } = dayParts(ts); return <div className="sday">{rel && <b>{rel}</b>}<span>{full}</span></div>; };
const longWhen = (ts: number) => new Date(ts * 1000).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', year: new Date(ts * 1000).getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined, hour: '2-digit', minute: '2-digit' });
type Desc = ReturnType<typeof describe>;
// one row of the list: a day header, a quiet gap, a message, or your own interaction(s) (n: repeats folded into one row)
type Ent = { k: string; day?: number; gap?: number; it?: Item; a?: Interaction; d?: Desc; n?: number; oldest?: number; same?: string };
const savedMe = () => { try { return localStorage.getItem('stream.me') === '1'; } catch { return false; } };

function query(sel: Sel, dir: Dir, space: string) {
  const p = new URLSearchParams();
  if (space) p.set('space', space);
  if (dir) p.set('dir', dir);
  if (sel.net) p.set('network', sel.net);
  if (sel.acct) p.set('account', sel.acct);
  if (sel.folder === 'archived') p.set('archived', '1'); else if (sel.folder === 'unread') p.set('unread', '1');
  return p;
}

/** Every message of every chat, one line each, newest first, under a timeline strip. */
export function Stream({ visible }: { visible: boolean }) {
  const phone = usePhone(); // phone: arrow-only direction labels so the header fits one line (css/mobile.css)
  const sel = useStore(s => s.sel), accounts = useStore(s => s.accounts);
  const rawSearch = useStore(s => s.search).trim(), search = rawSearch.toLowerCase();
  const [dir, setDir] = useState<Dir>('');
  const [jump, setJump] = useState({ at: 0 }); // show messages up to this time; 0 = the latest. A new object reloads.
  const [range, setRange] = useState(7 * DAY);
  const [date, setDate] = useState('');
  const [tl, setTl] = useState(() => ({ ticks: [] as Tick[], until: now() }));
  const [me, setMeState] = useState(savedMe);
  const setMe = (v: boolean) => { setMeState(v); try { localStorage.setItem('stream.me', v ? '1' : '0'); } catch { /* private mode */ } };
  const acts = useRef({ items: [] as Interaction[], seqs: new Set<number>(), span: '', ticks: [] as Interaction[] }).current;
  // the list is appended to in place; redraw() shows the change
  const list = useRef({ items: [] as Item[], keys: new Set<string>(), done: false, top: true, anchor: null as { el: Element; y: number } | null, busy: false, err: false, gen: 0, shown: null as unknown, shownFilter: '', tlShown: '' }).current; // shown, tlShown: what was last loaded
  const [version, redraw] = useReducer((n: number) => n + 1, 0);
  const box = useRef<HTMLDivElement>(null), strip = useRef<HTMLDivElement>(null);
  const { id: space, match, data } = useSpaces();
  const includesChat = (id: string) => match({ id, account: id.split(':', 1)[0] });
  const showActivity = (it: Interaction) => meShown(it) && (!space || (!!it.chatId && includesChat(it.chatId)));
  const filter = JSON.stringify([sel, dir, space, space && data.revision]);

  const loadMore = async () => {
    if (list.busy || list.done) return;
    list.busy = true;
    const gen = list.gen, p = query(sel, dir, space), last = list.items.at(-1);
    if (last) { p.set('before', String(last.ts)); p.set('beforeSeq', String(last.seq)); }
    else if (jump.at) p.set('before', String(Math.floor(jump.at) + 1));
    const page = await api<StreamItem[]>('/api/stream?' + p).catch(e => { if (list.items.length) errToast('Stream: ')(e); return null; });
    if (gen !== list.gen) return;
    list.busy = false;
    list.err = !page;
    if (!page) { redraw(); return; }
    if (page.length < PAGE) list.done = true;
    for (const it of page) if (!list.keys.has(keyOf(it))) { list.keys.add(keyOf(it)); list.items.push(it); } // a live message may have come first
    redraw();
    loadActs();
  };

  // the interactions in the time the list covers (from the oldest loaded message to the newest, or now)
  const span = () => {
    const first = list.items[0], last = list.items.at(-1);
    const from = list.done ? 0 : last ? last.ts * 1000 : 0;
    const to = list.top ? 0 : first ? first.ts * 1000 + 999 : jump.at * 1000;
    return { from, to };
  };
  const loadActs = async () => {
    if (!me) return;
    const { from, to } = span(), key = from + '-' + to + '-' + list.gen;
    if (acts.span === key) return;
    acts.span = key;
    const p = new URLSearchParams({ limit: '1000', from: String(from) });
    if (to) p.set('to', String(to));
    const page = await api<Interaction[]>('/api/interactions?' + p).catch(() => null);
    if (!page || acts.span !== key) return;
    for (const it of page) if (!acts.seqs.has(it.seq) && showActivity(it)) { acts.seqs.add(it.seq); acts.items.push(it); }
    redraw();
  };

  // after a jump the list starts in the past: scrolling up loads the newer messages above it, keeping the view in place
  const loadNewer = async () => {
    const first = list.items[0];
    if (list.busy || list.top || !first) return;
    list.busy = true;
    const gen = list.gen, p = query(sel, dir, space);
    p.set('after', String(first.ts)); p.set('afterSeq', String(first.seq));
    const page = await api<StreamItem[]>('/api/stream?' + p).catch(e => { errToast('Stream: ')(e); return null; });
    if (gen !== list.gen) return;
    list.busy = false;
    if (!page) return;
    if (page.length < PAGE) list.top = true; // reached the latest: live messages go on top again
    const fresh = page.filter(it => !list.keys.has(keyOf(it)));
    fresh.forEach(it => list.keys.add(keyOf(it)));
    const b = box.current, el = b && [...b.querySelectorAll('.sl')].find(e => e.getBoundingClientRect().bottom > b.getBoundingClientRect().top);
    if (el) list.anchor = { el, y: el.getBoundingClientRect().top };
    list.items.unshift(...fresh);
    redraw();
    loadActs();
  };
  useLayoutEffect(() => {
    const a = list.anchor, b = box.current;
    list.anchor = null;
    if (a && b && a.el.isConnected) b.scrollTop += a.el.getBoundingClientRect().top - a.y;
  }, [version]);

  // (re)load when shown and the filter or the jump time changed; changes made while hidden wait until it is shown
  useEffect(() => {
    if (!visible || (list.shown === jump && list.shownFilter === filter)) return;
    Object.assign(list, { shown: jump, shownFilter: filter });
    Object.assign(list, { items: [], keys: new Set(), done: false, top: !jump.at, anchor: null, busy: false, err: false, gen: list.gen + 1 });
    Object.assign(acts, { items: [], seqs: new Set(), span: '' });
    redraw();
    loadMore().then(() => { if (box.current) box.current.scrollTop = 0; return loadNewer(); });
  }, [visible, filter, jump]);
  useEffect(() => {
    const want = filter + range;
    if (!visible || (list.tlShown === want && now() - tl.until < 60)) return;
    list.tlShown = want;
    setTl({ ticks: [], until: now() });
    const until = now(), p = query(sel, dir, space);
    p.set('since', String(Math.floor(until - range)));
    api<Tick[]>('/api/timeline?' + p).catch(e => { errToast('Timeline: ')(e); return []; }).then(ticks => { if (list.tlShown === want) setTl({ ticks, until }); });
  }, [visible, filter, range]);

  // "Me" switched on: fill in the interactions of what is loaded, and the timeline's lane
  useEffect(() => {
    if (!visible) return;
    if (me) loadActs(); else redraw();
  }, [me, visible]);
  const [meTicks, setMeTicks] = useState<{ t: number; a: boolean }[]>([]);
  useEffect(() => {
    if (!visible || !me) return;
    const p = new URLSearchParams({ limit: '1000', from: String(Math.floor((now() - range) * 1000)) });
    let cancelled = false;
    api<Interaction[]>('/api/interactions?' + p).then(l => {
      if (!cancelled) setMeTicks(l.filter(showActivity).map(it => ({ t: it.ts / 1000, a: it.origin === 'cmd' })));
    }, () => {});
    return () => { cancelled = true; };
  }, [visible, me, range, tl.until, filter]);

  // back after a connection outage: fetch what arrived meanwhile (connection.ts)
  useEffect(() => onReconnect(() => { if (list.top && list.items.length) { list.top = false; void loadNewer(); } }), [filter, jump]);
  // live: new messages go on top when the stream shows the latest messages
  useEffect(() => onEvent(async ev => {
    if (ev.type === 'interaction') {
      const it = ev.data;
      if (!me || !showActivity(it) || acts.seqs.has(it.seq)) return;
      setMeTicks(t => [...t, { t: it.ts / 1000, a: it.origin === 'cmd' }]);
      if (!list.top) return;
      const c = it.chatId ? getState().chats.find(x => x.id === it.chatId) : undefined;
      acts.seqs.add(it.seq);
      acts.items.unshift({ ...it, chatName: c?.name, network: c?.network });
      redraw();
      return;
    }
    if (ev.type === 'edited') {
      const it = list.keys.has(keyOf(ev.data)) && list.items.find(x => x.chatId === ev.data.chatId && x.id === ev.data.id);
      if (it) { it.text = ev.data.text; redraw(); }
    }
    if (ev.type !== 'message') return;
    const m = ev.data, gen = list.gen;
    if (list.shownFilter !== filter || !includesChat(m.chatId) || (dir && (dir === 'out') !== m.fromMe)) return;
    // A new thread can arrive before the debounced chat list refresh. Resolve it before filtering.
    const known = getState().chats.find(x => x.id === m.chatId);
    const c = !known || (sel.folder === 'unread' && !known.unread)
      ? await api<Chat>(chatURL(m.chatId, '')).catch(() => null) : known;
    if (!c || gen !== list.gen || list.keys.has(keyOf(m)) || !inSel(c, sel)) return;
    list.keys.add(keyOf(m));
    setTl(t => (now() - t.until < 120 ? { ticks: [...t.ticks, { t: m.ts, o: m.fromMe, n: c.network }], until: now() } : t));
    if (!list.top) return;
    list.items.unshift({ ...m, seq: 0, chatName: c.name, network: c.network, account: c.account, isGroup: c.isGroup, isForum: c.isForum, live: true });
    redraw();
  }), [filter, jump, me]);

  // rows with day headers and "quiet" gaps between them
  const rows = useMemo(() => {
    const out: Ent[] = [];
    let prev: { ts: number } | undefined;
    // your interactions inside the loaded span, newest first, merged in by time
    const { from, to } = span();
    const mine = me ? acts.items.filter(a => a.ts >= from && (!to || a.ts <= to)).sort((a, b) => b.ts - a.ts) : [];
    let ai = 0;
    const putActs = (beforeTs: number) => {
      for (; ai < mine.length && mine[ai].ts / 1000 >= beforeTs; ai++) {
        const a = mine[ai], d = describe(a), ts = a.ts / 1000;
        if (search && ![d.verb, d.where, d.what].some(s => s.toLowerCase().includes(search))) continue;
        // the same thing again and again (switching terminals, reopening a view): one row with ×n
        const last = out.at(-1), same = [d.verb, d.where, d.what, DEVICE(a.device), d.cls].join('\n');
        if (last?.a && last.same === same && last.oldest! - ts < 1800) { last.n!++; last.oldest = ts; prev = { ts }; continue; }
        if (!prev || dayKey(prev.ts) !== dayKey(ts)) out.push({ k: 'day a' + a.seq, day: ts });
        out.push({ k: 'a' + a.seq, a, d, n: 1, oldest: ts, same });
        prev = { ts };
      }
    };
    for (const it of list.items) {
      putActs(it.ts);
      if (search && ![it.chatName, it.text, it.sender].some(s => (s || '').toLowerCase().includes(search))) continue;
      const k = keyOf(it);
      if (!prev || dayKey(prev.ts) !== dayKey(it.ts)) out.push({ k: 'day ' + k, day: it.ts });
      else if (prev.ts - it.ts >= 3600) out.push({ k: 'gap ' + k, gap: prev.ts - it.ts });
      out.push({ k, it });
      prev = it;
    }
    if (list.done) putActs(-Infinity);
    return out.map(e => e.day !== undefined ? <DayHead key={e.k} ts={e.day} />
      : e.gap !== undefined ? <div key={e.k} className="sgap"><span>{gap(e.gap)} quiet</span></div>
      : e.a ? <MeRow key={e.k} it={e.a} d={e.d!} n={e.n!} oldest={e.oldest!} />
      : <Row key={e.k} it={e.it!} text={e.it!.text} account={acctName(accounts, accounts.find(a => a.id === e.it!.account)) || netName(e.it!.network)} />);
  }, [version, search, accounts, me]);

  // shade the part of the timeline that the list currently shows
  const since = tl.until - range, pos = (ts: number) => (ts - since) / range * 100;
  const shade = () => {
    const win = strip.current?.querySelector<HTMLElement>('.win'), b = box.current;
    if (!win || !b || !visible) return;
    const r = b.getBoundingClientRect();
    const rowAt = (y: number) => {
      for (let dy = 0; dy < 60; dy += 6) { const e = document.elementFromPoint(r.left + 20, y + dy)?.closest<HTMLElement>('.sl'); if (e) return e; }
    };
    const top = rowAt(r.top + 30), bottom = rowAt(r.bottom - 66) || top;
    win.style.display = top ? '' : 'none';
    if (!top) return;
    const a = Math.max(0, pos(+bottom!.dataset.ts!)), z = Math.min(100, pos(+top.dataset.ts!));
    win.style.left = a + '%';
    win.style.width = Math.max(0, z - a) + '%';
  };
  useLayoutEffect(shade);
  // a moment picked on the timeline (or "Latest") also shows in the date box, so it says where the list starts
  const pickJump = (j: { at: number }) => { setDate(j.at ? dayStr(j.at) : ''); setJump(j); };
  const latest = () => {
    if (jump.at || date) pickJump({ at: 0 });
    else box.current?.scrollTo({ top: 0, behavior: 'smooth' });
  };
  const loading = !list.items.length && !list.done && !list.err;
  const retry = () => { list.err = false; redraw(); void loadMore(); };
  const noun = dir === 'in' ? 'incoming messages' : dir === 'out' ? 'outgoing messages' : 'messages';
  const upTo = jump.at ? ' up to ' + new Date(jump.at * 1000).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  // live rows flash once, not again when they are re-mounted (search); they are always at the top
  useEffect(() => { for (const it of list.items) { if (!it.live) break; it.live = false; } }, [version]);

  return (
    <>
      <div id="head" className="shead">
        <span>Stream</span>
        {phone && <SpaceBar compact />}
        <Seg label="Direction" options={[['', 'All'], ['in', ARROW.in + (phone ? '' : ' Incoming')], ['out', ARROW.out + (phone ? '' : ' Outgoing')]]} value={dir} pick={setDir} />
        <button type="button" className={'metog' + (me ? ' on' : '')} aria-pressed={me} title="Show your own activity (what you opened and did) in the stream" onClick={() => setMe(!me)}>⟲ Me</button>
        <span className="grow" />
        <Seg label="Timeline range" title="How much time the timeline strip shows" options={[[DAY, '24h'], [7 * DAY, '7d'], [30 * DAY, '30d'], [365 * DAY, '1y']]} value={range} pick={setRange} />
        <label className={'sdate' + (date ? ' on' : '')} title="Show messages up to this day">
          <span aria-hidden="true">📅</span>
          <span className="sdate-l">{date ? new Date(date + 'T12:00:00').toLocaleDateString([], { day: 'numeric', month: 'short', year: date.slice(0, 4) !== String(new Date().getFullYear()) ? 'numeric' : undefined }) : phone ? '' : 'Go to date'}</span>
          <input type="date" aria-label="Show messages up to this day" value={date} max={dayStr(now())}
            onClick={e => { try { (e.currentTarget as HTMLInputElement & { showPicker?: () => void }).showPicker?.(); } catch { /* not allowed: native fallback */ } }}
            onChange={e => { setDate(e.target.value); if (e.target.value) setJump({ at: new Date(e.target.value + 'T23:59:59').getTime() / 1000 }); }} />
        </label>
        <button type="button" className={'slatest' + (jump.at ? ' on' : '')} title={jump.at ? 'Showing older messages: back to the newest' : 'Scroll to the newest message'} onClick={latest}>{jump.at ? '↑ Latest' : 'Latest'}</button>
      </div>
      <div id="stream">
        <Timeline ref={strip} ticks={tl.ticks} me={me ? meTicks : null} since={since} range={range} onPick={pickJump} />
        {jump.at > 0 && !list.top && <div className="sjump" role="status"><span>Showing messages up to <b>{longWhen(jump.at)}</b></span><button type="button" className="slink" onClick={latest}>Back to latest ↑</button></div>}
        <div id="slist" ref={box} onKeyDown={e => {
          // ↑/↓ move between rows, Enter opens one
          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
          const rs = [...e.currentTarget.querySelectorAll<HTMLElement>('.sl[tabindex]')], i = rs.indexOf(document.activeElement as HTMLElement);
          const n = rs[i < 0 ? 0 : Math.max(0, Math.min(rs.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
          if (n) { e.preventDefault(); n.focus(); n.scrollIntoView({ block: 'nearest' }); }
        }} onScroll={e => { const b = e.currentTarget; if (b.scrollHeight - b.scrollTop - b.clientHeight < 400) loadMore(); else if (b.scrollTop < 400) loadNewer(); shade(); }}>
          {rows.length ? rows : loading ? (
            <div className="sskel" role="status" aria-label="Loading messages">{Array.from({ length: 12 }, (_, i) => <div key={i} className="sk" style={{ ['--w' as string]: 30 + (i * 37) % 55 + '%' }}><i /><i /><i /><i /></div>)}</div>
          ) : (
            <div className="sempty" role="status">
              <div className="sempty-ic" aria-hidden="true">{list.err ? '⚠' : rawSearch ? '⌕' : '≋'}</div>
              <div className="sempty-t">{list.err ? 'Couldn’t load the stream' : rawSearch ? <>No {list.done ? '' : 'loaded '}{noun} match “{rawSearch}”</> : <>No {noun}{upTo}</>}</div>
              <div className="sempty-d">{list.err ? 'The server didn’t answer. Check the connection and try again.'
                : rawSearch ? (list.done ? 'Nothing in the whole stream matches.' : 'Only the messages loaded so far are searched.')
                : jump.at ? 'Nothing arrived or was sent before this moment with these filters.'
                : dir ? 'Try showing both directions.' : (sel.folder && sel.folder !== 'all') || sel.net || space ? 'Nothing here with the current filter on the left.' : 'Messages from your connected accounts show up here as they arrive.'}</div>
              <div className="sempty-a">
                {list.err && <button type="button" className="primary" onClick={retry}>Try again</button>}
                {!list.err && rawSearch && !list.done && <button type="button" onClick={loadMore}>Search older messages</button>}
                {!list.err && !rawSearch && dir && <button type="button" onClick={() => setDir('')}>Show all directions</button>}
                {!list.err && jump.at > 0 && <button type="button" onClick={latest}>Show the latest</button>}
              </div>
            </div>
          )}
          {rows.length > 0 && (list.err
            ? <div className="send">Couldn’t load older messages · <button type="button" className="slink" onClick={retry}>Try again</button></div>
            : list.done
            ? <div className="send">No older {noun}</div>
            : <div className="send"><button type="button" className="slink" onClick={loadMore}>{rawSearch ? 'Search older messages' : 'Load older messages'}</button></div>)}
        </div>
      </div>
    </>
  );
}

function gap(s: number) {
  const m = Math.round(s / 60);
  return m < 60 ? m + 'm' : m < 1440 ? Math.floor(m / 60) + 'h ' + (m % 60 ? (m % 60) + 'm' : '') : Math.floor(m / 1440) + 'd ' + Math.floor((m % 1440) / 60) + 'h';
}

function Seg<T extends string | number>({ options, value, pick, label, title }: { options: [T, string][]; value: T; pick: (v: T) => void; label?: string; title?: string }) {
  return <div className="seg" role="group" aria-label={label} title={title}>{options.map(([v, l]) => <button key={v} type="button" aria-pressed={v === value} className={v === value ? 'on' : ''} onClick={() => pick(v)}>{l}</button>)}</div>;
}

// the row's message text: in email rows the chat name is the subject and every message is an email, so the ✉️
// glyph and a repeat of the subject at the start of the text are noise
function rowText(it: Item, text: string) {
  let t = (text || '').replace(/\s+/g, ' ').trim();
  // media messages are stored as "📷 Photo <caption>" already: don't put a second glyph in front
  const icon = it.media && !/^\p{Extended_Pictographic}/u.test(t) ? MEDIA_ICON[it.media] : '';
  if (isMailNet(getState().accounts, it.network)) {
    t = t.replace(/^\u2709\uFE0F?\s*/, '');
    const subj = (it.chatName || '').trim();
    if (subj && t.toLowerCase().startsWith(subj.toLowerCase())) t = t.slice(subj.length).replace(/^[\s:·—–-]+/, '') || t;
    return icon && icon !== '✉️' ? icon + ' ' + t : t;
  }
  return (icon ? icon + ' ' : '') + t;
}

// text is a prop so an edit redraws the row
const Row = memo(function Row({ it, text, account }: { it: Item; text: string; account: string }) {
  // the sender is left out when it only repeats the chat name
  const dir = it.fromMe ? 'out' : 'in', who = it.isGroup && it.sender !== it.chatName ? (it.fromMe ? 'You' : it.sender) : '';
  const open = () => {
    const c: Chat = getState().chats.find(x => x.id === it.chatId)
      || { id: it.chatId, name: it.chatName, network: it.network, account: it.account, isGroup: it.isGroup, isForum: it.isForum, lastText: '', lastTs: 0, unread: 0 };
    openChat(c, c.isForum && it.topic ? it.topic : 0, 'Topic', { ts: it.ts, id: it.id });
  };
  return (
    <div className={`sl ${dir}${it.live ? ' new' : ''}`} data-ts={it.ts} onClick={open} tabIndex={0} onKeyDown={e => { if (e.key === 'Enter') open(); }}>
      <span className="tm" title={new Date(it.ts * 1000).toLocaleString()}>{clock(it.ts)}</span>
      <span className={'nd ' + it.network} title={account}>{netLetter(it.network)}</span>
      <span className={'ar ' + dir} title={it.fromMe ? 'Outgoing' : 'Incoming'}>{ARROW[dir]}</span>
      <span className="cn" style={{ color: `hsl(${hue(it.chatId)} 55% var(--cn-l))` }}>{it.chatName || it.chatId}</span>
      <span className="tx" title={text}>{who && <b>{who}: </b>}{rowText(it, text)}</span>
    </div>
  );
});

// ---------- timeline strip: incoming above the line, outgoing below; click to jump ----------

interface TimelineProps {
  ref: React.Ref<HTMLDivElement>;
  ticks: Tick[];
  me: { t: number; a: boolean }[] | null; // your interactions (a: an action), on their own lane; null = off
  since: number;
  range: number;
  onPick: (jump: { at: number }) => void; // at 0 = the latest
}
const Timeline = memo(function Timeline({ ref, ticks, me, since, range, onPick }: TimelineProps) {
  const [width, setWidth] = useState(800);
  const [hover, setHover] = useState<{ x: number; ts: number } | null>(null);
  const el = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const ro = new ResizeObserver(([e]) => { if (e.contentRect.width) setWidth(Math.round(e.contentRect.width)); });
    ro.observe(el.current!);
    return () => ro.disconnect();
  }, []);
  const pos = (ts: number) => (ts - since) / range * 100;
  const at = (e: React.MouseEvent) => { const r = el.current!.getBoundingClientRect(), x = e.clientX - r.left; return { x, ts: since + x / r.width * range }; };

  // a histogram: messages per bucket of ~3px, incoming up from the axis, outgoing down, stacked by network
  const n = Math.max(20, Math.floor(width / 3)), LANE = 22, AX = 24, H = me ? 60 : 48;
  const hist = useMemo(() => {
    const inB: Record<string, number>[] = [], outB: Record<string, number>[] = [], meB: number[] = [], meA: number[] = [];
    const tot = (b?: Record<string, number>) => (b ? Object.values(b).reduce((s, v) => s + v, 0) : 0);
    for (const t of ticks) {
      const i = Math.floor((t.t - since) / range * n);
      if (i < 0 || i >= n) continue;
      const b = t.o ? outB : inB, c = (b[i] ||= {});
      c[t.n] = (c[t.n] || 0) + 1;
    }
    for (const t of me || []) { const i = Math.floor((t.t - since) / range * n); if (i >= 0 && i < n) { meB[i] = (meB[i] || 0) + 1; if (t.a) meA[i] = 1; } }
    let max = 1, meMax = 1;
    // scale to the 95th percentile of non-empty buckets so one spike doesn't flatten everything (spikes clip at the lane edge)
    const vals: number[] = [];
    for (let i = 0; i < n; i++) { const a = tot(inB[i]), b = tot(outB[i]); if (a) vals.push(a); if (b) vals.push(b); meMax = Math.max(meMax, meB[i] || 0); }
    vals.sort((a, b) => a - b);
    if (vals.length) max = Math.max(1, vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.95))]);
    const rects: ReactNode[] = [];
    const lane = (b: Record<string, number>[], up: boolean) => b.forEach((c, i) => {
      if (!c) return;
      const sum = tot(c), h = Math.min(LANE + 2, Math.max(2, Math.sqrt(sum / max) * LANE));
      let acc = 0;
      const order = netIds();
      for (const net of Object.keys(c).sort((x, y) => order.indexOf(x) - order.indexOf(y))) {
        const sh = h * c[net] / sum;
        rects.push(<rect key={(up ? 'i' : 'o') + i + net} className={'n-' + net} x={i + 0.12} width={0.76} y={up ? AX - acc - sh : AX + 1 + acc} height={sh} />);
        acc += sh;
      }
    });
    lane(inB, true); lane(outB, false);
    meB.forEach((c, i) => { if (c) { const h = Math.max(2, Math.sqrt(c / meMax) * 9); rects.push(<rect key={'m' + i} className={meA[i] ? 'n-act' : 'n-me'} x={i + 0.12} width={0.76} y={51} height={h} />); } });
    return { rects, inB, outB, meB, tot };
  }, [ticks, me, since, range, n]);

  const labels = useMemo(() => {
    const out: ReactNode[] = [];
    const step = range <= DAY ? 3 * 3600 : range <= 7 * DAY ? DAY : range <= 30 * DAY ? 5 * DAY : 30 * DAY;
    const first = new Date(since * 1000);
    first.setMinutes(0, 0, 0);
    if (step >= DAY) first.setHours(0);
    const today = new Date().toDateString();
    for (let t = first.getTime() / 1000; t < since + range; t += step) {
      const x = pos(t), d = new Date(t * 1000);
      if (x < 0) continue;
      out.push(<span key={'g' + t} className="tl-grid" style={{ left: x + '%' }} />);
      if (x < 3 || x > 96) continue;
      const label = step < DAY ? clock(t) : step === DAY && d.toDateString() === today ? 'Today' : d.toLocaleDateString([], { day: 'numeric', month: 'short' });
      out.push(<span key={'l' + t} className="tl-lbl" style={{ left: x + '%' }}>{label}</span>);
    }
    return out;
  }, [since, range]);

  const setRef = (node: HTMLDivElement | null) => { if (typeof ref === 'function') ref(node); else if (ref) ref.current = node; };
  const hb = hover ? Math.floor((hover.ts - since) / range * n) : -1;
  const hin = hover ? hist.tot(hist.inB[hb]) : 0, hout = hover ? hist.tot(hist.outB[hb]) : 0;
  return (
    <div id="tl" className={me ? 'me' : ''} ref={setRef} style={{ ['--h' as string]: H + 'px' }}>
      <div className="tl-side" aria-hidden="true">
        <span style={{ top: AX - 16 }} title="Incoming">{ARROW.in}</span>
        <span style={{ top: AX + 3 }} title="Outgoing">{ARROW.out}</span>
        {me && <span style={{ top: 49 }} title="You">⟲</span>}
      </div>
      <div className="tl-plot" ref={el} title="Messages over time: incoming above the line, outgoing below. Click to show the messages from that moment."
        onMouseMove={e => setHover(at(e))} onMouseLeave={() => setHover(null)} onClick={e => { const t = at(e).ts; onPick({ at: t >= now() - 60 ? 0 : t }); }}>
        {labels}
        <div className="tl-axis" />
        <svg className="tl-bars" viewBox={`0 0 ${n} ${H}`} preserveAspectRatio="none" height={H} aria-hidden="true">{hist.rects}</svg>
        {!ticks.length && <span className="tl-none">No messages in this period</span>}
        <div className="win" />
        {hover && <div className={'tl-hover' + (hover.x > width - 190 ? ' flip' : '')} style={{ left: hover.x }}>
          <span>{new Date(hover.ts * 1000).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}{hin || hout ? <em> · {hin ? ARROW.in + hin : ''}{hin && hout ? ' ' : ''}{hout ? ARROW.out + hout : ''}</em> : null}</span>
        </div>}
      </div>
    </div>
  );
});

const backToStream = { label: 'Back to stream', fn: () => setState({ mode: 'stream' }) };
const DEVICE = (d?: string) => (!d ? '' : d.startsWith('phone') ? '📱' : d.startsWith('tablet') ? '▭' : '🖥');

/** One of your interactions in the stream ("Me"). */
const MeRow = memo(function MeRow({ it, d, n, oldest }: { it: Interaction; d: Desc; n: number; oldest: number }) {
  const jumpable = !!it.chatId || typeof it.data?.path === 'string';
  return (
    <div className={'sl me ' + d.cls} data-ts={it.ts / 1000} onClick={jumpable ? () => jumpTo(it, backToStream) : undefined}
      tabIndex={jumpable ? 0 : undefined} onKeyDown={jumpable ? e => { if (e.key === 'Enter') jumpTo(it, backToStream); } : undefined}
      title={(n > 1 ? n + ' times, ' + clock(oldest) + '–' + clock(it.ts / 1000) + ' · ' : '') + new Date(it.ts).toLocaleString() + (it.device ? ' · ' + it.device : '')}>
      <span className="tm">{clock(it.ts / 1000)}</span>
      <span className="dv">{DEVICE(it.device)}</span>
      <span className="ar">{d.icon}</span>
      <span className="cn" style={it.chatId ? { color: `hsl(${hue(it.chatId)} 55% var(--cn-l))` } : undefined}>{d.where || d.verb}</span>
      <span className="tx">{d.where ? d.verb : ''}{d.what ? (d.where ? ' · ' : '') + d.what : ''}{n > 1 && <span className="sx"> ×{n}</span>}</span>
    </div>
  );
});
