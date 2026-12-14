import { useCallback, useEffect, useRef, useState } from 'react';
import { api, chatURL } from '../core/api';
import { errToast, getState, onEvent, openChat, toast, type Open } from '../core/store';
import type { Chat, Message } from '../core/types';
import { chatHasCap, isEmailChat, netName, netUI } from '../core/nets';
import { copyText, dayKey, dayLabel } from '../core/util';
import './chatnav.css';

// In-chat navigation (used by ChatView.tsx): the pinned-message bar, the "@" button to the unread
// mentions, the "N unread messages" line, jump to a date, loading newer messages after a jump,
// pin/unpin and "Info" in the message menu, and the message info dialog. Server: web_chatnav.go.

type SetMsgs = React.Dispatch<React.SetStateAction<Message[] | null>>;
interface PinnedMsg extends Message { pinUntil?: number; missing?: boolean }
interface MsgRef { id: string; ts: number }
interface Pins { list: PinnedMsg[]; canPin: boolean; why: string }

const PENDING = 'pending-';
const enc = encodeURIComponent;
const box = () => document.getElementById('msgs');
/** mentions already jumped to, per chat (the chat is re-opened on each jump) */
const seenMentions = new Map<string, Set<string>>();
/** chats with pinned messages: the network pins or lists pins, and the chat isn't a broadcast list (UI hint broadcastSuffix) */
const pinNet = (c: Chat) => {
  const accs = getState().accounts;
  const bc = netUI(c.network).broadcastSuffix as string | undefined;
  return (chatHasCap(accs, c, 'pin') || chatHasCap(accs, c, 'pins')) && !(bc && c.id.endsWith(bc));
};

/** A function whose identity never changes but always runs the latest closure. */
function useLatest<A extends unknown[], R>(fn: (...a: A) => R): (...a: A) => R {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...a: A) => ref.current(...a), []);
}

export interface ChatNav {
  /** pinned-message bar, under the chat header */
  bar: React.ReactNode;
  /** floating "@" button (unread mentions), next to the ↓ button */
  floating: React.ReactNode;
  /** dialogs: date picker, pin confirmation, pinned list, message info */
  layer: React.ReactNode;
  /** the "N unread messages" line before message m, if it goes there */
  separator: (m: Message) => React.ReactNode;
  /** first load: scroll to the unread line; false when there is none */
  scrollToUnread: () => boolean;
  /** opened at an older message: load the next page when scrolled near the end */
  loadNewer: () => void;
  /** a note under the last message while newer ones load */
  newerNote: React.ReactNode;
  /** message menu items: Pin / Unpin, Info */
  items: (m: Message, close: () => void) => React.ReactNode;
  /** chat ⋯ menu items: Jump to date */
  headItems: (close: () => void) => React.ReactNode;
  /** open the date picker */
  pickDate: () => void;
  /** go to a message of this chat: scroll to it when loaded, else re-open the chat there; toasts when it is gone */
  jumpTo: (id: string, back?: { label: string; fn: () => void }) => Promise<boolean>;
}

export function useChatNav(open: Open, msgs: Message[] | null, setMsgs: SetMsgs, scrollToMsg: (id: string) => boolean): ChatNav {
  const { chat, topic, jump } = open;
  const tq = topic > 0 ? '&topic=' + topic : '';
  const latest = () => openChat(chat, topic, open.topicTitle);

  const jumpTo = useLatest(async (id: string, back?: { label: string; fn: () => void }) => {
    if (scrollToMsg(id)) return true;
    try {
      await api(chatURL(chat.id, '/messages?aroundId=' + enc(id) + tq)); // check that it exists (and load it) before leaving this view
    } catch (e) {
      const msg = (e as Error).message;
      toast(/not found|deleted/i.test(msg) ? "That message isn't available here (it was deleted, or it is older than the history stored in this app)" : "Couldn't open the message: " + msg);
      return false;
    }
    openChat(chat, topic, open.topicTitle, { id, backLabel: back?.label || 'Back to latest messages', back: back?.fn || latest });
    return true;
  });

  // ---------- pinned messages ----------
  const [pins, setPins] = useState<Pins | null>(null);
  const [pinIdx, setPinIdx] = useState(0);
  const [pinList, setPinList] = useState(false);
  const [confirm, setConfirm] = useState<{ m: Message; unpin: boolean } | null>(null);
  const loadPins = useLatest(() => {
    if (!pinNet(chat)) return;
    api<{ pins: PinnedMsg[] | null; canPin: boolean; why: string }>(chatURL(chat.id, '/pins' + (topic > 0 ? '?topic=' + topic : '')))
      .then(r => setPins({ list: r.pins || [], canPin: r.canPin, why: r.why }), () => {});
  });
  useEffect(() => { loadPins(); }, []);
  useEffect(() => onEvent(ev => {
    if (ev.type === 'pins' && ev.data.chatId === chat.id) loadPins();
    else if (ev.type === 'deleted' && ev.data.chatId === chat.id) setPins(p => p && { ...p, list: p.list.filter(m => !ev.data.ids.includes(m.id)) });
  }), []);
  const list = pins?.list || [];
  const idx = Math.min(pinIdx, Math.max(0, list.length - 1));
  const cur = list[idx];
  const doPin = (m: Message, unpin: boolean) => {
    setConfirm(null);
    api(chatURL(chat.id, '/messages/' + enc(m.id) + '/pin'), { unpin }).then(() => {
      toast(unpin ? 'Unpinned' : 'Pinned');
      loadPins();
    }, errToast(unpin ? 'Unpin: ' : 'Pin: '));
  };

  const bar = cur && (
    <div className="cn-pins" role="region" aria-label="Pinned messages">
      <PinMarks count={list.length} idx={idx} />
      <button type="button" className="cn-pinmain"
        title={list.length > 1 ? 'Jump to pinned message (click again for the next one)' : 'Jump to pinned message'}
        onClick={() => { jumpTo(cur.id); if (list.length > 1) setPinIdx((idx + 1) % list.length); }}>
        <span className="cn-pinhead">
          <span className="cn-pinlabel">Pinned message</span>
          {list.length > 1 && <span className="cn-pincount">#{list.length - idx} / {list.length}</span>}
        </span>
        <span className="cn-pintext"><PinPreview m={cur} chat={chat} /></span>
      </button>
      <div className="cn-pinacts">
        {list.length > 1 && (
          <button type="button" className="cn-pinbtn cn-pinall" title={`All ${list.length} pinned messages`}
            aria-label={`All ${list.length} pinned messages`} onClick={() => setPinList(true)}>
            <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
              <path d="M2.5 4h11M2.5 8h11M2.5 12h7" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" fill="none" />
            </svg>
            <span className="cn-pinall-n">{list.length}</span>
          </button>
        )}
        {pins?.canPin && (
          <button type="button" className="cn-pinbtn cn-pinunpin" title="Unpin this message for everyone"
            aria-label="Unpin message" onClick={() => setConfirm({ m: cur, unpin: true })}>
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" fill="none" />
            </svg>
          </button>
        )}
      </div>
    </div>
  );

  // ---------- unread mentions ----------
  const [ments, setMents] = useState<MsgRef[]>([]);
  useEffect(() => {
    if (!chat.isGroup || !(chat.unread > 0) || isEmailChat(getState().accounts, chat)) return;
    api<MsgRef[]>(chatURL(chat.id, '/mentions?unread=' + chat.unread + tq)).then(l => {
      const seen = seenMentions.get(chat.id);
      setMents((l || []).filter(r => !seen?.has(r.id)));
    }, () => {});
  }, []);
  const nextMention = () => {
    const r = ments[0];
    if (!r) return;
    if (!seenMentions.has(chat.id)) seenMentions.set(chat.id, new Set());
    seenMentions.get(chat.id)!.add(r.id);
    setMents(ms => ms.slice(1));
    jumpTo(r.id);
  };
  const floating = ments.length > 0 && (
    <div className="cv-anchor bottom cn-anchor">
      <button type="button" className="cn-at" onClick={nextMention}
        title={ments.length === 1 ? 'Go to the unread mention of you' : `Go to the next of ${ments.length} unread mentions of you`} aria-label="Next unread mention">
        @<span className="n">{ments.length > 99 ? '99+' : ments.length}</span>
      </button>
    </div>
  );

  // ---------- "N unread messages" line (fixed at the first load) ----------
  const unread = useRef<{ id: string; n: number } | null | undefined>(undefined);
  if (unread.current === undefined && msgs) unread.current = !jump && topic <= 0 && chat.unread > 0 ? firstUnread(msgs, chat.unread) : null;
  const separator = (m: Message) => unread.current?.id === m.id && (
    <div className="cn-unread" role="separator"><span>{unread.current.n === 1 ? '1 unread message' : unread.current.n + ' unread messages'}</span></div>
  );
  const scrollToUnread = () => {
    const el = box()?.querySelector('.cn-unread');
    if (!el) return false;
    el.scrollIntoView({ block: 'start' });
    return true;
  };

  // ---------- newer messages after a jump ----------
  const newer = useRef({ done: !jump, busy: false, anchor: '', failed: 0 });
  const [newerBusy, setNewerBusy] = useState(false);
  if (!newer.current.anchor && msgs?.length) newer.current.anchor = msgs.findLast(m => !m.id.startsWith(PENDING))?.id || '';
  const loadNewer = useLatest(async () => {
    const st = newer.current;
    if (st.done || st.busy || !st.anchor || Date.now() - st.failed < 5000) return;
    st.busy = true;
    setNewerBusy(true);
    const page = await api<Message[] | null>(chatURL(chat.id, '/newer?after=' + enc(st.anchor) + tq)).catch(() => undefined);
    st.busy = false;
    setNewerBusy(false);
    if (page === undefined) { st.failed = Date.now(); return; }
    if (!page?.length) { st.done = true; return; }
    st.anchor = page[page.length - 1].id;
    setMsgs(cur => cur && mergeSorted(cur, page));
  });
  const newerNote = newerBusy && <div className="older">Loading newer messages…</div>;

  // ---------- jump to date ----------
  const [dateOpen, setDateOpen] = useState(false);
  const pickDate = useLatest(() => setDateOpen(true));
  const goDate = async (day: string) => {
    const [y, mo, d] = day.split('-').map(Number);
    if (!y || !mo || !d) return;
    const ts = Math.floor(new Date(y, mo - 1, d).getTime() / 1000);
    let ref: MsgRef;
    try {
      ref = await api<MsgRef>(chatURL(chat.id, '/date?ts=' + ts + tq));
    } catch (e) {
      toast("Couldn't jump to that date: " + (e as Error).message);
      return;
    }
    setDateOpen(false);
    if (dayKey(ref.ts) !== dayKey(ts)) toast(`No messages on ${dayLabel(ts, true)}; showing the ${ref.ts > ts ? 'next' : 'last'} one`);
    if (scrollToMsg(ref.id)) return;
    openChat(chat, topic, open.topicTitle, { id: ref.id, ts: ref.ts, backLabel: 'Back to latest messages', back: latest });
  };

  // ---------- message info ----------
  const [info, setInfo] = useState<Message | null>(null);

  const items = (m: Message, close: () => void) => {
    if (m.id.startsWith(PENDING)) return null;
    const it = (label: string, fn: () => void, title?: string) =>
      <button type="button" className="it" role="menuitem" title={title} onClick={() => { close(); fn(); }}>{label}</button>;
    const pinned = list.some(p => p.id === m.id);
    return <>
      {pins?.canPin && it(pinned ? '📌  Unpin' : '📌  Pin', () => setConfirm({ m, unpin: pinned }),
        pinned ? 'Unpin this message for everyone in the chat' : 'Pin this message at the top of the chat for everyone')}
      {it('ⓘ  Info', () => setInfo(m), 'When it was sent, read status and details')}
    </>;
  };
  const headItems = (close: () => void) => (
    <button type="button" className="it" role="menuitem" onClick={() => { close(); setDateOpen(true); }}>📅  Jump to date…</button>
  );

  const layer = <>
    {confirm && (
      <Dialog title={confirm.unpin ? 'Unpin message?' : 'Pin message?'} close={() => setConfirm(null)}>
        <div className="cn-quote">{pinSnippet(confirm.m, chat)}</div>
        <p>{confirm.unpin ? 'It is unpinned for everyone in this chat.'
          : (netUI(chat.network).pinNote as string)
            || 'Everyone in this chat sees it pinned at the top. It is pinned silently, without notifying the members.'}</p>
        <div className="cn-foot">
          <button type="button" onClick={() => setConfirm(null)}>Cancel</button>
          <button type="button" className="primary" autoFocus onClick={() => doPin(confirm.m, confirm.unpin)}>{confirm.unpin ? 'Unpin' : 'Pin'}</button>
        </div>
      </Dialog>
    )}
    {pinList && (
      <PinListDialog list={list} activeIdx={idx} chat={chat} canPin={!!pins?.canPin}
        close={() => setPinList(false)}
        onPick={(p, i) => { setPinList(false); setPinIdx(i); jumpTo(p.id); }}
        onUnpin={p => { setPinList(false); setConfirm({ m: p, unpin: true }); }} />
    )}
    {dateOpen && <DateDialog chat={chat} close={() => setDateOpen(false)} go={goDate} />}
    {info && <InfoDialog m={info} chat={chat} close={() => setInfo(null)} />}
  </>;

  return { bar, floating, layer, separator, scrollToUnread, loadNewer, newerNote, items, headItems, pickDate, jumpTo };
}

/** The newest n incoming messages start at…; if fewer are loaded, at the oldest loaded incoming one. */
function firstUnread(msgs: Message[], n: number): { id: string; n: number } | null {
  let first = '', seen = 0;
  for (let i = msgs.length - 1; i >= 0 && seen < n; i--) {
    if (msgs[i].fromMe) continue;
    first = msgs[i].id;
    seen++;
  }
  return first ? { id: first, n } : null;
}

/** cur plus page, without duplicates, in time order (live messages may already sit after the gap). */
function mergeSorted(cur: Message[], page: Message[]) {
  const have = new Set(cur.map(m => m.id));
  const add = page.filter(m => !have.has(m.id));
  if (!add.length) return cur;
  return [...cur, ...add].sort((a, b) => a.ts - b.ts);
}

const MEDIA_TAG: Record<string, string> = {
  photo: 'Photo',
  video: 'Video',
  audio: 'Audio',
  voice: 'Voice message',
  sticker: 'Sticker',
  document: 'File',
};

function PinMarks({ count, idx }: { count: number; idx: number }) {
  if (count <= 1) {
    return <div className="cn-marks" aria-hidden="true"><span className="on" /></div>;
  }
  if (count <= 4) {
    return (
      <div className="cn-marks" aria-hidden="true">
        {Array.from({ length: count }, (_, i) => <span key={i} className={i === idx ? 'on' : ''} />)}
      </div>
    );
  }
  const top = Math.round((idx / (count - 1)) * 21);
  return (
    <div className="cn-marks track" aria-hidden="true">
      <span className="thumb" style={{ transform: `translateY(${top}px)` }} />
    </div>
  );
}

function PinPreview({ m, chat }: { m: PinnedMsg; chat: Chat }) {
  if (m.missing) return <span className="cn-pinmiss">Message not loaded yet — click to open</span>;
  const who = m.fromMe ? 'You' : m.sender || (chat.isGroup ? '' : chat.name);
  const mediaLabel = m.media ? MEDIA_TAG[m.media] || m.media : '';
  const body = (m.text || m.fileName || '').replace(/\s+/g, ' ').trim();
  return <>
    {who && <span className="cn-pinwho">{who}: </span>}
    {mediaLabel && <span className="cn-pinmedia">{mediaLabel}{body ? ' · ' : ''}</span>}
    {body || (!mediaLabel && 'Message')}
  </>;
}

function pinSnippet(m: PinnedMsg, chat: Chat) {
  if (m.missing) return 'Message not loaded yet (click to open)';
  const who = m.fromMe ? 'You' : m.sender || (chat.isGroup ? '' : chat.name);
  const text = (m.text || m.fileName || (m.media ? MEDIA_TAG[m.media] || m.media : '')).replace(/\s+/g, ' ').trim() || 'Message';
  return (who ? who + ': ' : '') + text;
}

function PinListDialog({ list, activeIdx, chat, canPin, close, onPick, onUnpin }: {
  list: PinnedMsg[];
  activeIdx: number;
  chat: Chat;
  canPin: boolean;
  close: () => void;
  onPick: (p: PinnedMsg, idx: number) => void;
  onUnpin: (p: PinnedMsg) => void;
}) {
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const rows = list
    .map((p, i) => ({ p, i }))
    .filter(({ p }) => !needle || pinSnippet(p, chat).toLowerCase().includes(needle));
  return (
    <Dialog title={`Pinned messages (${list.length})`} close={close} wide>
      {list.length > 5 && (
        <input type="search" className="cn-pinfilter" placeholder="Filter pinned messages…"
          value={q} onChange={e => setQ(e.target.value)} autoFocus />
      )}
      <div className="cn-pinlist">
        {rows.length === 0 && <div className="cn-pinempty">No pinned messages match “{q.trim()}”</div>}
        {rows.map(({ p, i }) => (
          <div key={p.id} className={'cn-pinrow' + (i === activeIdx ? ' on' : '')}>
            <button type="button" className="cn-pinpick" onClick={() => onPick(p, i)}>
              <span className="cn-pinmeta">
                <span className="cn-pinnum">#{list.length - i}</span>
                {p.ts ? <span className="cn-pindate">{dayLabel(p.ts, true)}</span> : null}
              </span>
              <span className="cn-pintext"><PinPreview m={p} chat={chat} /></span>
            </button>
            {canPin && (
              <button type="button" className="cn-pinbtn cn-pinunpin" title="Unpin for everyone"
                aria-label="Unpin message" onClick={() => onUnpin(p)}>
                <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                  <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" fill="none" />
                </svg>
              </button>
            )}
          </div>
        ))}
      </div>
    </Dialog>
  );
}

// ---------- dialogs ----------

function Dialog({ title, close, children, wide }: { title: string; close: () => void; children: React.ReactNode; wide?: boolean }) {
  useEffect(() => { // Esc closes this before anything under it reacts
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopImmediatePropagation();
      e.stopPropagation();
      close();
    };
    addEventListener('keydown', esc, true);
    return () => removeEventListener('keydown', esc, true);
  }, []);
  return (
    <div className="cn-back" onMouseDown={e => { if (e.target === e.currentTarget) close(); }}>
      <div className={'cn-dlg' + (wide ? ' wide' : '')} role="dialog" aria-modal aria-label={title}>
        <div className="cn-head"><b>{title}</b><button type="button" className="x" aria-label="Close" onClick={close}>✕</button></div>
        <div className="cn-body">{children}</div>
      </div>
    </div>
  );
}

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function DateDialog({ chat, close, go }: { chat: Chat; close: () => void; go: (day: string) => Promise<void> }) {
  const today = new Date();
  const [day, setDay] = useState(iso(today));
  const [busy, setBusy] = useState(false);
  const run = async (d: string) => { setBusy(true); await go(d); setBusy(false); };
  const ago = (days: number, months = 0) => { const d = new Date(); d.setMonth(d.getMonth() - months); d.setDate(d.getDate() - days); return iso(d); };
  const quick: [string, string][] = [['Today', ago(0)], ['Yesterday', ago(1)], ['A week ago', ago(7)], ['A month ago', ago(0, 1)], ['A year ago', ago(0, 12)]];
  return (
    <Dialog title="Jump to date" close={close}>
      <div className="cn-chips">
        {quick.map(([label, d]) => <button key={label} type="button" disabled={busy} onClick={() => run(d)}>{label}</button>)}
      </div>
      <form className="cn-date" onSubmit={e => { e.preventDefault(); run(day); }}>
        <input type="date" value={day} max={iso(today)} onChange={e => setDay(e.target.value)} aria-label="Date" autoFocus />
        <button type="submit" className="primary" disabled={busy || !day}>{busy ? 'Loading…' : 'Go'}</button>
      </form>
      <p className="cn-note">{(netUI(chat.network).dateLookup as string)
        || 'Searches the messages stored in this app; scroll up in the chat to load older history first.'}</p>
    </Dialog>
  );
}

/** What the ticks of one of our messages mean on its network. */
export function receiptText(chat: Chat, m: Message): string {
  const s = m.status || 0;
  if (s === -1) return 'Sending…';
  if (s === -2) return 'Not sent';
  const ui = netUI(chat.network);
  if (ui.sent) return ui.sent as string;
  if (ui.receipts === 'double') {
    return s >= 3 ? (chat.isGroup ? 'Read (✓✓) by at least one member' : 'Read (✓✓)')
      : 'Sent (✓), not read yet; ✓✓ appears once it is read';
  }
  if (ui.receipts === 'blue') {
    const by = chat.isGroup ? ' by at least one member (per-member receipts are not kept)' : '';
    return s >= 3 ? 'Read (blue ✓✓)' + by : s === 2 ? 'Delivered (✓✓)' + by + ', not read yet' : s === 1 ? 'Sent (✓), not delivered yet' : 'Sent';
  }
  return 'Sent';
}

function InfoDialog({ m, chat, close }: { m: Message; chat: Chat; close: () => void }) {
  const full = (ts: number) => new Date(ts * 1000).toLocaleString([], { dateStyle: 'full', timeStyle: 'medium' });
  const rows: [string, React.ReactNode][] = [
    ['Sent', full(m.ts)],
  ];
  if (m.edited) rows.push(['Edited', 'Yes (the time of the edit is not recorded)']);
  rows.push(['From', m.fromMe ? 'You' : m.sender || chat.name || '—']);
  if (m.fromMe) rows.push(['Status', receiptText(chat, m)]);
  if (m.forward) rows.push(['Forwarded from', m.forward]);
  if (m.replyToId || m.replyText) rows.push(['Reply to', (m.replySender ? m.replySender + ': ' : '') + (m.replyText || 'a message')]);
  if (m.media) rows.push(['Attachment', [m.media, m.fileName, m.mime].filter(Boolean).join(' · ')]);
  if (m.reactions?.length) rows.push(['Reactions', m.reactions.map(r => r.emoji + (r.count > 1 ? ' ' + r.count : '')).join('  ')]);
  rows.push(['Chat', (chat.name || chat.id) + ' · ' + netName(chat.network)]);
  rows.push(['Message ID', <span className="cn-id">{m.id}<button type="button" className="cn-copy" title="Copy ID"
    onClick={() => copyText(m.id).then(() => toast('Copied'), errToast())}>⧉</button></span>]);
  return (
    <Dialog title="Message info" close={close}>
      <dl className="cn-info">
        {rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
      </dl>
    </Dialog>
  );
}
