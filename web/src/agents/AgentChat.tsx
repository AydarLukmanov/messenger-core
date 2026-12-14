import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { SESSION } from '../core/api';
import { HerdrError, herdr, statusOf } from './herdrClient';
import type { HTerminal } from './herdrClient';
import { copyText } from '../core/util';
import { FileViz, HtmlBlock, vizPath } from './AgentViz';
import './agentchat.css';

// Agents → Chat: the agent's conversation as messages, read from its own session log
// (GET /api/herdr/transcript, agent_transcript.go). Shown over the terminal, which stays attached
// underneath so keys still reach it. Terminals without a log (shells, added machines) show their
// screen as text instead.
// Fast: blocks are built from items with per-item caches (same objects across polls), rows are
// React.memo'd on them, markdown is parsed once per text, offscreen blocks skip rendering
// (content-visibility). Older history comes in pages ("Load earlier", ?before=<prev>).
// Messages waiting for the agent show as "Queued" bubbles under the conversation: Claude Code and
// Antigravity's queues come from their own files (queued, agents/queue.go); for Codex, what was sent from
// here (noteSent) until the message turns up in the log.

interface ApprovalReview {
  outcome: string;
  risk_level: string;
  user_authorization: string;
  rationale: string;
}

export interface ChatItem {
  role: 'user' | 'assistant' | 'thinking' | 'tool' | 'result' | 'system' | 'approval';
  text: string; name?: string; detail?: string; ref?: string; err?: boolean; ts?: string;
  review?: ApprovalReview;
  /** tool items: the absolute file path the tool wrote/edited/read/published */
  path?: string;
}
/** the agent's status line (agent_status.go): what its terminal's status line shows */
export interface AgentStatus {
  model?: string; effort?: string; ctx?: number; cost?: number; updated?: number;
  /** the context in tokens (last request) and the window's size */
  ctxTokens?: number; ctxWindow?: number;
  /** tokens the session consumed so far, all requests summed */
  used?: { input: number; cacheWrite: number; cacheRead: number; output: number; total: number };
  fiveHour?: { used: number; resetsAt?: number }; weekly?: { used: number; resetsAt?: number };
}
interface TranscriptRes {
  /** Claude Code & Antigravity: messages still in the input queue (agents/queue.go) */
  queued?: string[] | null;
  agent?: string; sessionId?: string; source: 'transcript' | 'none'; items?: ChatItem[] | null; next?: number; cut?: boolean;
  status?: AgentStatus;
  /** where older items start: pass as ?before= to get them; 0/absent = the start of the log */
  prev?: number;
}
type Data = { addr: string; session: string; source: '' | 'transcript' | 'none'; items: ChatItem[]; cut: boolean; prev: number; error: string };

const MAX_ITEMS = 4000;
const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b[=>78DEHM]/g;
const stripAnsi = (s: string) => s.replace(ANSI, '');

async function fetchTranscript(t: string, q: string): Promise<TranscriptRes> {
  const r = await fetch('/api/herdr/transcript?t=' + encodeURIComponent(t) + q, {
    credentials: 'same-origin', headers: { 'X-Messenger': '1', 'X-Session': SESSION },
  });
  if (r.status === 401) { location.replace('/login'); throw new HerdrError('unauthorized', 'Unauthorized'); }
  if (!r.ok) throw new HerdrError('http', (await r.text()).trim() || r.statusText);
  return r.json();
}
const readScreen = (terminal: string, lines: number) =>
  herdr<{ text: string }>('terminal.read', { terminal, lines }).then(r => stripAnsi(r.text ?? '').replace(/\s+$/, ''));

// what was sent to each terminal from the chat composers (Agents, Projects): shown as "Queued" until the
// log has it; kept for 2 hours at most, 20 per terminal
type Sent = { text: string; at: number };
const sentBy = new Map<string, Sent[]>();
const sentSubs = new Set<() => void>();
export function noteSent(addr: string, text: string) {
  const t = text.trim();
  if (!t) return;
  const now = Date.now();
  sentBy.set(addr, (sentBy.get(addr) ?? []).filter(x => now - x.at < 2 * 3600e3).slice(-19).concat({ text: t, at: now }));
  sentSubs.forEach(f => f());
}
const norm = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 80);
/** a message we sent is in the log: a user item from about then on (clocks may differ a little) whose text has it */
const inLog = (x: Sent, items: ChatItem[]) => {
  const n = norm(x.text);
  for (let i = items.length - 1; i >= 0 && i >= items.length - 400; i--) {
    const it = items[i];
    if (it.role !== 'user') continue;
    if (it.ts && +new Date(it.ts) < x.at - 120e3) break;
    const m = norm(it.text);
    if (m && (m.includes(n) || n.includes(m))) return true;
  }
  return false;
};

const emptyData = (addr: string): Data => ({ addr, session: '', source: '', items: [], cut: false, prev: 0, error: '' });

export function AgentChat({ t, visible, onKeys }: { t: HTerminal; visible: boolean; onKeys: (s: string) => void }) {
  const st = statusOf(t);
  const busy = st === 'working' || st === 'blocked';
  const [data, setData] = useState<Data>(() => emptyData(t.address));
  const [screen, setScreen] = useState('');
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [queued, setQueued] = useState<string[] | null>(null); // agent's own queue (Claude Code, Antigravity); null: not known for this agent
  const [, setSentTick] = useState(0);
  useEffect(() => { const f = () => setSentTick(n => n + 1); sentSubs.add(f); return () => { sentSubs.delete(f); }; }, []);
  const live = useRef({ busy, visible, off: 0, session: '', addr: t.address });
  live.current.busy = busy; live.current.visible = visible;
  const kick = useRef<() => void>(() => {});

  // the log, polled: quick while it works or waits, slow otherwise, paused while the view is hidden
  useEffect(() => {
    const L = live.current;
    L.off = 0; L.session = ''; L.addr = t.address;
    setData(emptyData(t.address));
    setScreen('');
    setStatus(null);
    setQueued(null);
    let stop = false, timer = 0, inflight = false;
    const schedule = () => {
      clearTimeout(timer);
      if (stop || !L.visible) return;
      const fast = L.busy && document.visibilityState === 'visible';
      timer = window.setTimeout(tick, fast ? 1200 : 4000);
    };
    const tick = async () => {
      if (stop || inflight) return;
      inflight = true;
      try {
        const r = await fetchTranscript(t.address, '&off=' + L.off);
        if (stop) return;
        const sid = r.sessionId ?? '';
        if (r.source === 'transcript' && sid !== L.session && L.off > 0) {
          // another session in the same terminal (/clear, /new, resume): start over from its tail
          L.session = sid; L.off = 0; inflight = false; void tick(); return;
        }
        L.session = sid;
        setStatus(s => sameStatus(s, r.status) ? s : r.status ?? null);
        setQueued(q => r.queued == null ? null : q && q.length === r.queued.length && q.every((x, i) => x === r.queued![i]) ? q : r.queued);
        if (r.source === 'none') {
          L.off = 0;
          // a past session (Projects: "session:…") has no screen to fall back to
          const text = t.address.startsWith('session:') ? '[this chat’s log was not found on this Mac]'
            : await readScreen(t.address, 400).catch(e => '[' + (e instanceof Error ? e.message : String(e)) + ']');
          if (stop) return;
          setScreen(text);
          setData(d => ({ ...d, source: 'none', session: '', items: [], cut: false, prev: 0, error: '' }));
        } else {
          const fresh = L.off === 0;
          const add = r.items ?? [];
          L.off = r.next ?? L.off;
          setData(d => {
            if (!fresh && !add.length && d.source === 'transcript' && !d.error) return d;
            let items = fresh ? add : d.items.concat(add);
            let cut = fresh ? !!r.cut : d.cut;
            let prev = fresh ? r.prev ?? 0 : d.prev;
            if (items.length > MAX_ITEMS) { items = items.slice(items.length - MAX_ITEMS); cut = true; prev = 0; }
            return { addr: t.address, session: sid, source: 'transcript', items, cut, prev, error: '' };
          });
        }
      } catch (e) {
        if (!stop) setData(d => ({ ...d, error: e instanceof Error ? e.message : String(e) }));
      } finally {
        inflight = false;
        schedule();
      }
    };
    kick.current = () => { clearTimeout(timer); void tick(); };
    void tick();
    const onVis = () => { if (document.visibilityState === 'visible') kick.current(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { stop = true; clearTimeout(timer); document.removeEventListener('visibilitychange', onVis); kick.current = () => {}; };
  }, [t.address]);
  // back in view, or it starts working: look now rather than at the next slow tick
  useEffect(() => { if (visible) kick.current(); }, [visible, busy]);

  // waiting for a choice that only the screen shows: its last lines, polled
  const [ask, setAsk] = useState('');
  useEffect(() => {
    if (st !== 'blocked' || !visible) { setAsk(''); return; }
    let stop = false, timer = 0;
    const go = () => readScreen(t.address, 60).then(s => { if (!stop) setAsk(lastLines(s, 20)); }, () => {})
      .finally(() => { if (!stop) timer = window.setTimeout(go, 1500); });
    void go();
    return () => { stop = true; clearTimeout(timer); };
  }, [st, visible, t.address]);

  // scrolling: follow the bottom only when the reader is already there
  const scroller = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const anchor = useRef<{ h: number; top: number } | null>(null); // set just before older items go in on top
  const [newBelow, setNewBelow] = useState(false);

  // older pages: "Load earlier" (also when scrolled near the top), keeping the reader's place
  const [older, setOlder] = useState<'' | 'loading' | 'error'>('');
  const olderBusy = useRef(false);
  const dataRef = useRef(data); dataRef.current = data;
  const loadEarlier = async () => {
    const d = dataRef.current;
    if (!d.prev || olderBusy.current || d.source !== 'transcript') return;
    olderBusy.current = true; setOlder('loading');
    const { addr, session, prev } = d;
    try {
      const r = await fetchTranscript(addr, '&before=' + prev);
      if (live.current.addr !== addr || live.current.session !== session || (r.sessionId && r.sessionId !== session)) { setOlder(''); return; }
      const el = scroller.current;
      anchor.current = el ? { h: el.scrollHeight, top: el.scrollTop } : null;
      setData(x => (x.addr !== addr || x.session !== session || x.prev !== prev ? x
        : { ...x, items: (r.items ?? []).concat(x.items), prev: r.prev ?? 0, cut: x.cut && !!r.prev }));
      setOlder('');
    } catch {
      setOlder('error');
    } finally { olderBusy.current = false; }
  };
  useEffect(() => { setOlder(''); }, [t.address, data.session]);

  const onScroll = () => {
    const el = scroller.current; if (!el) return;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    if (atBottom.current && newBelow) setNewBelow(false);
    if (el.scrollTop < 400 && !atBottom.current && dataRef.current.prev && !olderBusy.current && older !== 'error') void loadEarlier();
  };
  const toBottom = () => { const el = scroller.current; if (el) el.scrollTop = el.scrollHeight; atBottom.current = true; setNewBelow(false); };
  const count = data.source === 'none' ? screen.length : data.items.length;
  useLayoutEffect(() => { atBottom.current = true; setNewBelow(false); }, [t.address, data.session]);
  useLayoutEffect(() => {
    const a = anchor.current, el = scroller.current;
    if (a && el) {
      anchor.current = null;
      // older items went in on top: keep what the reader sees where it was (unless the browser's scroll anchoring already did)
      if (Math.abs(el.scrollTop - a.top) < 2) el.scrollTop = a.top + (el.scrollHeight - a.h);
      return;
    }
    if (!count) return;
    if (atBottom.current) toBottom(); else setNewBelow(true);
  }, [count, screen, ask, st]); // eslint-disable-line react-hooks/exhaustive-deps
  // the box or its content changes size (phone keyboard, textarea growing, a preview loading): stay at the bottom
  useEffect(() => {
    const el = scroller.current; if (!el) return;
    const ro = new ResizeObserver(() => { if (atBottom.current && !anchor.current) el.scrollTop = el.scrollHeight; });
    ro.observe(el);
    if (list.current) ro.observe(list.current);
    return () => ro.disconnect();
  }, [data.source]);

  const blocks = useMemo(() => toBlocks(data.items), [data.items]);
  // one time + Copy line per turn: under the turn's last reply; Copy takes all of the turn's replies
  // and how long the turn took (its user message to its last reply), when that is a minute or more
  const turnMeta = useMemo(() => {
    const m = new Map<string, string>(), d = new Map<string, string>();
    let texts: string[] = [], lastKey = '', start = NaN, stop = NaN;
    const end = () => {
      if (lastKey) { m.set(lastKey, texts.join('\n\n')); const s = took(stop - start); if (s) d.set(lastKey, s); }
      texts = []; lastKey = ''; start = stop = NaN;
    };
    for (const b of blocks) {
      if (b.kind !== 'item') continue;
      if (b.item.role === 'user') { end(); start = b.item.ts ? +new Date(b.item.ts) : NaN; }
      else if (b.item.role === 'assistant') { texts.push(b.item.text); lastKey = b.key; stop = b.item.ts ? +new Date(b.item.ts) : NaN; }
    }
    end();
    return { m, d };
  }, [blocks]);
  const choices = useMemo(() => parseAsk(ask), [ask]);
  const msg = (t.status?.msg || '').replace(/\s+/g, ' ').trim();

  // the "Working…" strip: since the prompt that started it (or since we saw it start)
  const seen = useRef<{ addr: string; at: number } | null>(null);
  if (st !== 'working') seen.current = null;
  else if (!seen.current || seen.current.addr !== t.address) seen.current = { addr: t.address, at: Date.now() };
  let workFrom = seen.current?.at ?? 0, lastTool = '';
  if (st === 'working') {
    for (let i = data.items.length - 1; i >= 0; i--) {
      const it = data.items[i];
      if (!lastTool && it.role === 'tool' && it.name !== 'Poll') lastTool = toolTitle(it);
      if (it.role === 'user') {
        const u = it.ts ? +new Date(it.ts) : NaN;
        if (u && u < workFrom && Date.now() - u < 2 * 3600e3) workFrom = u;
        break;
      }
    }
  }
  const last = blocks.length - 1;

  // waiting messages: the agent's own queue (Claude Code, Antigravity), plus what was sent from here and isn't in the log yet
  // (while the agent works; a message sent to an idle agent shows "Sending…" for a few seconds at most)
  const now = Date.now();
  const pending: { text: string; key: string; sending: boolean }[] = [];
  if (busy) (queued ?? []).forEach((q, i) => pending.push({ text: q, key: 'q' + i, sending: false }));
  if (data.source === 'transcript') for (const x of sentBy.get(t.address) ?? []) {
    if (now - x.at > 2 * 3600e3 || (!busy && now - x.at > 15e3) || inLog(x, data.items)) continue;
    const n = norm(x.text);
    if (pending.some(p => { const m = norm(p.text); return m.includes(n) || n.includes(m); })) continue;
    pending.push({ text: x.text, key: 's' + x.at, sending: !busy || (queued != null && now - x.at < 4e3) });
  }
  // a message just sent from here: show it (scroll down); others: stay at the bottom if already there
  const sentN = (sentBy.get(t.address) ?? []).length, lastSent = useRef(sentN);
  useLayoutEffect(() => {
    const mine = sentN !== lastSent.current; lastSent.current = sentN;
    if (mine || atBottom.current) toBottom();
  }, [pending.length, sentN]); // eslint-disable-line react-hooks/exhaustive-deps
  // a "Sending…" one turns into nothing or "Queued" by itself: look again in a moment
  const recheck = pending.length > 0;
  useEffect(() => {
    if (!recheck) return;
    const id = window.setTimeout(() => setSentTick(n => n + 1), 2000);
    return () => clearTimeout(id);
  });

  return (
    <div className="ac" aria-label="Conversation">
      <div className="ac-scroll" ref={scroller} onScroll={onScroll}>
        {data.source === '' && !data.error && <div className="ac-empty"><span className="ac-spin" />Loading the conversation…</div>}
        {data.error && data.source === '' && (
          <div className="ac-empty ac-failed" role="alert">
            <b>Couldn’t load the conversation</b>
            <span className="ac-failed-d">{data.error}</span>
            <span className="ac-failed-d">Retrying by itself; ⌨ Terminal still works.</span>
            <button type="button" onClick={() => kick.current()}>Try again</button>
          </div>
        )}
        {data.source === 'none' && (<>
          <div className="ac-sys">No conversation log for this terminal: its screen as text</div>
          <pre className="ac-screen">{screen || ' '}</pre>
        </>)}
        {data.source === 'transcript' && (<div className="ac-list" ref={list}>
          {data.prev > 0 ? (
            <button type="button" className="ac-older" onClick={() => void loadEarlier()} disabled={older === 'loading'}>
              {older === 'loading' ? <><span className="ac-spin" />Loading…</> : older === 'error' ? 'Couldn’t load — try again' : '↑ Load earlier'}
            </button>
          ) : data.cut ? <div className="ac-sys">earlier messages not shown</div> : null}
          {!data.items.length && <div className="ac-empty ac-none"><b>No messages yet</b><span>Write to the agent below; its replies show here.</span></div>}
          {blocks.map((b, i) => <Block key={b.key} b={b} term={t.address} live={i === last && busy} meta={turnMeta.m.get(b.key)} took={turnMeta.d.get(b.key)} />)}
          {pending.map(p => (
            <div key={p.key} className="ac-row ac-user ac-queued">
              <div className="ac-bubble">{p.text}</div>
              <div className="ac-meta"><span className="ac-qlabel">{p.sending ? 'Sending…' : '⏳ Queued: the agent gets it when it is free'}</span></div>
            </div>
          ))}
        </div>)}
      </div>
      {data.error && data.source !== '' && (
        <div className="ac-lost" role="status">
          <span>Can’t reach the log: {data.error} · retrying…</span>
          <button type="button" className="ac-link" onClick={() => kick.current()}>Retry</button>
        </div>
      )}
      {newBelow && <button type="button" className="ac-new" onClick={toBottom}>↓ New</button>}
      {st === 'working' && (
        <div className="ac-status working" role="status">
          <span className="ac-pulse" /><b>Working</b>
          {workFrom > 0 && <Elapsed from={workFrom} />}
          {(msg || lastTool) && <span className="ac-wmsg">{msg || lastTool}</span>}
        </div>
      )}
      {st === 'blocked' && (
        <div className="ac-status blocked" role="status">
          <div className="ac-ask-h"><span className="ac-pulse" />Needs you{msg ? <span className="ac-ask-msg"> — {msg}</span> : null}</div>
          {data.source !== 'none' && ask && (choices.question || !choices.list.length) && <pre className="ac-ask">{choices.list.length ? choices.question : ask}</pre>}
          {choices.list.length > 0 && (
            <div className="ac-choices" role="group" aria-label="Choices">
              {choices.list.map(c => (
                <button key={c.n} type="button" className={'ac-choice' + (c.cur ? ' cur' : '')} onClick={() => onKeys(c.n)} title={'Press ' + c.n + ': ' + c.label}>
                  <span className="ac-choice-n">{c.n}</span><span className="ac-choice-l">{c.label}</span>
                </button>
              ))}
            </div>
          )}
          {choices.hint && <div className="ac-ask-hint">{choices.hint}</div>}
          <div className="ac-ask-keys">
            {!choices.list.length && (['1', '2', '3'] as const).map(k => <button key={k} type="button" onClick={() => onKeys(k)} title={'Press ' + k}>{k}</button>)}
            <button type="button" className={choices.list.length ? '' : 'primary'} onClick={() => onKeys('\r')} title={choices.list.length ? 'Press Enter: picks the highlighted choice' : 'Press Enter'}>⏎ Enter</button>
            <button type="button" onClick={() => onKeys('\x1b')} title="Press Esc">Esc</button>
          </div>
        </div>
      )}
      {status && <StatusLine s={status} />}
    </div>
  );
}

const sameStatus = (a: AgentStatus | null, b?: AgentStatus) => JSON.stringify(a) === JSON.stringify(b ?? null);

/** 37k, 1.2M: a token count, short */
export const fmtTok = (n: number) => n < 1000 ? String(n) : n < 1e6 ? (n < 1e4 ? (n / 1e3).toFixed(1).replace(/\.0$/, '') : Math.round(n / 1e3)) + 'k'
  : (n < 1e7 ? (n / 1e6).toFixed(2).replace(/\.?0+$/, '') : n < 1e8 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') : Math.round(n / 1e6)) + 'M';
const fullTok = (n: number) => n.toLocaleString() + ' tokens';

/** The status line alone, polled (for views without the conversation: Agents → Terminal, Projects' terminal). */
export function AgentStatusBar({ t, visible }: { t: HTerminal; visible: boolean }) {
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const st = statusOf(t);
  const busy = st === 'working' || st === 'blocked';
  useEffect(() => { setStatus(null); }, [t.address]);
  useEffect(() => {
    if (!visible) return;
    let stop = false, timer = 0;
    const tick = async () => {
      try {
        const r = await fetchTranscript(t.address, '&only=status');
        if (!stop) setStatus(s => sameStatus(s, r.status) ? s : r.status ?? null);
      } catch { /* keep the last one */ }
      if (!stop) timer = window.setTimeout(tick, busy && document.visibilityState === 'visible' ? 3000 : 10000);
    };
    void tick();
    return () => { stop = true; clearTimeout(timer); };
  }, [t.address, visible, busy]);
  return status ? <StatusLine s={status} /> : null;
}

/** The agent's status line, as in its terminal: model · effort · context · 5h · weekly (with reset times). */
export function StatusLine({ s }: { s: AgentStatus }) {
  const [, tick] = useState(0);
  useEffect(() => { const id = window.setInterval(() => tick(n => n + 1), 30000); return () => clearInterval(id); }, []);
  const now = Date.now() / 1000;
  const left = (at?: number) => {
    if (!at || at <= now) return '';
    const m = Math.round((at - now) / 60);
    return m < 60 ? m + 'm' : m < 48 * 60 ? Math.floor(m / 60) + 'h' + (m % 60 ? String(m % 60).padStart(2, '0') : '') : Math.round(m / 1440) + 'd';
  };
  const lvl = (p: number) => (p >= 90 ? ' hot' : p >= 70 ? ' warm' : '');
  const win = (label: string, w?: { used: number; resetsAt?: number }) => {
    if (!w || (w.resetsAt && w.resetsAt <= now)) return null; // a window that has reset since: unknown until the next reply
    const l = left(w.resetsAt);
    return (
      <span className={'ac-sl-i' + lvl(w.used)} title={label + ' limit: ' + Math.round(w.used) + '% used' + (w.resetsAt ? ', resets ' + new Date(w.resetsAt * 1000).toLocaleString() : '')}>
        <span className="ac-sl-k">{label}</span> {Math.round(w.used)}%{l && <span className="ac-sl-k"> ↻{l}</span>}
      </span>
    );
  };
  const age = s.updated ? now - s.updated : 0;
  return (
    <div className="ac-sl" title={s.updated ? 'As of ' + new Date(s.updated * 1000).toLocaleTimeString() + ' (the agent\'s last reply)' : undefined}>
      {s.model && <span className="ac-sl-i">{s.model}{s.effort && <span className="ac-sl-k"> {s.effort}</span>}</span>}
      {(s.ctx != null || s.ctxTokens) && (
        <span className={'ac-sl-i' + lvl(s.ctx ?? 0)} title={'Context window used' + (s.ctxTokens ? ': ' + fullTok(s.ctxTokens) : '') + (s.ctxWindow ? ' of ' + fullTok(s.ctxWindow) : '')}>
          <span className="ac-sl-k">ctx</span> {s.ctxTokens ? fmtTok(s.ctxTokens) + (s.ctxWindow ? '/' + fmtTok(s.ctxWindow) : '') : ''}{s.ctx != null && (s.ctxTokens ? <span className="ac-sl-k"> {Math.round(s.ctx)}%</span> : Math.round(s.ctx) + '%')}
        </span>
      )}
      {s.used && s.used.total > 0 && (
        <span className="ac-sl-i" title={'Tokens this session consumed so far, all requests summed: ' + fullTok(s.used.total)
          + '\n  input, new: ' + s.used.input.toLocaleString() + '\n  input, cache write: ' + s.used.cacheWrite.toLocaleString()
          + '\n  input, cache read: ' + s.used.cacheRead.toLocaleString() + '\n  output: ' + s.used.output.toLocaleString()}>
          <span className="ac-sl-k">used</span> {fmtTok(s.used.total)}<span className="ac-sl-k"> · out</span> {fmtTok(s.used.output)}
        </span>
      )}
      {win('5h', s.fiveHour)}
      {win('7d', s.weekly)}
      {s.cost != null && s.cost > 0 && <span className="ac-sl-i" title="Session cost estimate (list price)">${s.cost.toFixed(2)}</span>}
      {age > 3600 && <span className="ac-sl-k ac-sl-age">· {Math.round(age / 3600)}h ago</span>}
    </div>
  );
}

function Elapsed({ from }: { from: number }) {
  const [, tick] = useState(0);
  useEffect(() => { const id = window.setInterval(() => tick(n => n + 1), 1000); return () => clearInterval(id); }, []);
  const s = Math.max(0, Math.floor((Date.now() - from) / 1000));
  const p2 = (n: number) => String(n).padStart(2, '0');
  const txt = s < 60 ? s + 's' : s < 3600 ? Math.floor(s / 60) + 'm ' + p2(s % 60) + 's' : Math.floor(s / 3600) + 'h ' + p2(Math.floor(s / 60) % 60) + 'm';
  return <span className="ac-elapsed">{txt}</span>;
}

/** A question on screen with numbered choices ("❯ 1. Yes / 2. … / 3. No"): the text above them, the
 *  choices (the highlighted one marked), and a key hint below them ("Esc to cancel"). No choices: list empty. */
type Choice = { n: string; label: string; cur: boolean };
const OPT = /^\s*([❯›>▶→]\s*)?(\d)[.)]\s+(\S.*?)\s*$/;
const BOX = /^[\s│┃|╭╮╰╯─━┌┐└┘├┤═║]*$/;
function parseAsk(s: string): { question: string; list: Choice[]; hint: string } {
  const none = { question: s, list: [], hint: '' };
  if (!s) return none;
  const ls = s.split('\n').map(l => l.replace(/^\s*[│┃║]\s?/, '').replace(/\s?[│┃║]\s*$/, '').replace(/\s+$/, ''));
  // the last run of options numbered 1, 2, 3… (continuation lines: indented under the option)
  let first = -1, end = -1;
  const list: Choice[] = [];
  for (let i = 0; i < ls.length; i++) {
    const m = OPT.exec(ls[i]);
    if (!m) continue;
    if (m[2] === '1') { list.length = 0; first = i; }
    else if (!list.length || +m[2] !== list.length + 1) continue;
    list.push({ n: m[2], label: m[3], cur: !!m[1] });
    end = i;
    const ind = ls[i].search(/\d/);
    while (i + 1 < ls.length && ls[i + 1].trim() && !OPT.test(ls[i + 1]) && ls[i + 1].search(/\S/) > ind) {
      list[list.length - 1].label += ' ' + ls[++i].trim(); end = i;
    }
  }
  if (list.length < 2 || list.length > 9) return none;
  const tidy = (xs: string[]) => {
    const t = xs.filter(l => !(BOX.test(l) && /[─━═]{3,}/.test(l)));
    while (t.length && !t[0].trim()) t.shift();
    while (t.length && !t[t.length - 1].trim()) t.pop();
    return t;
  };
  const q = tidy(ls.slice(0, first));
  const ind = Math.min(...q.filter(l => l.trim()).map(l => l.search(/\S/)));
  return {
    question: q.map(l => l.slice(Number.isFinite(ind) ? ind : 0)).join('\n'),
    list,
    hint: tidy(ls.slice(end + 1)).map(l => l.trim()).filter(Boolean).join(' · ').slice(0, 200),
  };
}

const lastLines = (s: string, n: number) => {
  const ls = s.split('\n');
  while (ls.length && !ls[ls.length - 1].trim()) ls.pop();
  return ls.slice(-n).join('\n');
};

// ---------- items → blocks ----------
// Tool calls get their results; consecutive calls make one group; a plan update (TodoWrite,
// update_plan, update_steps) is its own block; a day line where the date changes. Every block is
// cached on its items, so a poll that adds items gives the same objects for what was already there
// and the memo'd rows don't re-render.
type ToolCall = { call: ChatItem; result?: ChatItem };
type Todo = { text: string; status: 'done' | 'doing' | 'todo' | 'skipped' };
type BlockT =
  | { kind: 'item'; key: string; item: ChatItem }
  | { kind: 'tools'; key: string; calls: ToolCall[]; viz: string[] }
  | { kind: 'todo'; key: string; tc: ToolCall; todos: Todo[] }
  | { kind: 'day'; key: string; day: string };

const ids = new WeakMap<object, number>();
let nextId = 1;
const idOf = (o: object) => { let n = ids.get(o); if (!n) ids.set(o, n = nextId++); return n; };
const itemBlocks = new WeakMap<ChatItem, BlockT>();
const tcCache = new WeakMap<ChatItem, ToolCall>();
const synthCalls = new WeakMap<ChatItem, ChatItem>();
const groupCache = new WeakMap<ToolCall, Extract<BlockT, { kind: 'tools' }>>();
const todoCache = new WeakMap<ChatItem, Todo[] | null>();
const todoBlocks = new WeakMap<ToolCall, Extract<BlockT, { kind: 'todo' }>>();
const dayBlocks = new Map<string, BlockT>();

function toolCall(it: ChatItem, res?: ChatItem): ToolCall {
  let call = it;
  if (it.role === 'result') { // a result without its call: shown as a row of its own
    call = synthCalls.get(it) ?? { ...it, role: 'tool', name: 'result' };
    synthCalls.set(it, call);
  }
  const c = tcCache.get(call);
  if (c && c.result === res) return c;
  const n: ToolCall = { call, result: res };
  tcCache.set(call, n);
  return n;
}
const todosOf = (it: ChatItem) => {
  if (!todoCache.has(it)) todoCache.set(it, kindOf(it.name) === 'todo' ? parseTodos(it) : null);
  return todoCache.get(it)!;
};

function toBlocks(items: ChatItem[]): BlockT[] {
  const results = new Map<string, ChatItem>(), called = new Set<string>();
  for (const it of items) {
    if (it.role === 'result' && it.ref) results.set(it.ref, it);
    if (it.role === 'tool' && it.ref) called.add(it.ref);
  }
  type Seg = BlockT | { kind: 'group'; calls: ToolCall[]; viz: string[] };
  const segs: Seg[] = [];
  let calls: ToolCall[] = [], viz: string[] = [], lastDay = '';
  const flush = () => { if (calls.length) segs.push({ kind: 'group', calls, viz }); calls = []; viz = []; };
  const day = (it: ChatItem) => {
    if (!it.ts) return;
    const d = new Date(it.ts);
    if (isNaN(+d)) return;
    const s = d.toDateString();
    if (s === lastDay) return;
    lastDay = s;
    let b = dayBlocks.get(s);
    if (!b) dayBlocks.set(s, b = { kind: 'day', key: 'd' + s, day: s });
    segs.push(b);
  };
  items.forEach((it, idx) => {
    if (it.role === 'result' && it.ref && called.has(it.ref)) return; // shown inside its call
    if (it.role === 'tool' || it.role === 'result') {
      const res = it.role === 'tool' ? (it.ref ? results.get(it.ref) : undefined) : it;
      if (it.role === 'tool' && it.name === 'Poll' && !res?.text?.trim()) return; // waiting on a script: nothing to show
      const tc = toolCall(it, res);
      const todos = it.role === 'tool' ? todosOf(it) : null;
      if (todos) {
        flush(); day(it);
        let b = todoBlocks.get(tc);
        if (!b) todoBlocks.set(tc, b = { kind: 'todo', key: 't' + idOf(tc.call), tc, todos });
        segs.push(b);
        return;
      }
      if (!calls.length) day(it);
      calls.push(tc);
      if (it.role === 'tool') {
        const p = vizPath(it);
        // a file it made: once the call is through (or it has moved on, for logs without results)
        if (p && (res ? !res.err : idx < items.length - 1)) { viz = viz.filter(x => x !== p); viz.push(p); }
      }
      return;
    }
    if (!it.text.trim()) return;
    flush(); day(it);
    let b = itemBlocks.get(it);
    if (!b) itemBlocks.set(it, b = { kind: 'item', key: 'i' + idOf(it), item: it });
    segs.push(b);
  });
  flush();
  // each file's preview once, in the last group that touched it
  const shown = new Set<string>();
  for (let i = segs.length - 1; i >= 0; i--) {
    const s = segs[i];
    if (s.kind !== 'group') continue;
    s.viz = s.viz.filter(p => !shown.has(p));
    s.viz.forEach(p => shown.add(p));
  }
  return segs.map(s => {
    if (s.kind !== 'group') return s;
    const first = s.calls[0];
    const old = groupCache.get(first);
    if (old && old.calls.length === s.calls.length && old.calls.every((c, k) => c === s.calls[k]) && old.viz.join('\n') === s.viz.join('\n')) return old;
    const b = { kind: 'tools' as const, key: 'g' + idOf(first.call), calls: s.calls, viz: s.viz };
    groupCache.set(first, b);
    return b;
  });
}

// ---------- plans: TodoWrite / update_plan / update_steps as a checklist ----------
const unq = (s: string) => { try { return JSON.parse('"' + s + '"') as string; } catch { return s; } };
const todoStatus = (s: string): Todo['status'] => {
  const x = s.toLowerCase();
  return /^(completed|complete|done|x)$/.test(x) ? 'done' : /^(in_progress|inprogress|active|running|doing|~|>)$/.test(x) ? 'doing'
    : /^(skipped|cancelled|canceled|-)$/.test(x) ? 'skipped' : 'todo';
};
function parseTodos(c: ChatItem): Todo[] | null {
  for (const s of [c.detail, c.text]) {
    if (!s || !/^\s*[[{]/.test(s)) continue;
    try {
      const j = JSON.parse(s) as unknown;
      const o = j as Record<string, unknown>;
      const arr = Array.isArray(j) ? j : (o.todos ?? o.plan ?? o.steps ?? o.tasks);
      if (Array.isArray(arr) && arr.length) {
        const out = arr.map((x: Record<string, unknown>) => ({
          text: String(x.content ?? x.title ?? x.step ?? x.description ?? x.text ?? ''), status: todoStatus(String(x.status ?? '')),
        })).filter(x => x.text);
        if (out.length) return out;
      }
    } catch { /* clipped JSON: below */ }
  }
  const src = (c.detail || '') + '\n' + c.text;
  const out: Todo[] = [];
  for (const m of src.matchAll(/\{[^{}]*\}/g)) {
    const st = /"status"\s*:\s*"([^"]*)"/.exec(m[0]);
    const tx = /"(?:content|title|step|description|text)"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(m[0]);
    if (st && tx) out.push({ text: unq(tx[1]), status: todoStatus(st[1]) });
  }
  if (out.length) return out;
  for (const l of src.split('\n')) {
    const m = /^\s*(?:[-*]\s*)?\[([ xX~>-])\]\s+(.+)$/.exec(l);
    if (m) out.push({ text: m[2], status: todoStatus(m[1] === ' ' ? '' : m[1]) });
  }
  return out.length ? out : null;
}

// ---------- tool kinds: icon, label, the group's one-line summary ----------
type Kind = 'run' | 'script' | 'edit' | 'write' | 'read' | 'search' | 'web' | 'browser' | 'agent' | 'todo' | 'ask' | 'publish' | 'wait' | 'mcp' | 'result' | 'other';
function kindOf(name = ''): Kind {
  const n = name.toLowerCase();
  if (n === 'result') return 'result';
  if (n === 'repl') return 'script';
  if (/^(poll|sleep|wait|schedule|monitor)$/.test(n)) return 'wait';
  if (n.startsWith('mcp__claude-in-chrome') || /browser|playwright|puppeteer/.test(n)) return 'browser';
  if (/^(bash|shell|local_shell|exec_command|run_command|run_terminal_cmd|command_status|send_command_input|bashoutput|killshell|write_stdin|unified_exec|container\.exec)$/.test(n)) return 'run';
  if (/^(edit|multiedit|apply_patch|edit_file|replace_file_content|multi_replace_file_content|notebookedit|str_replace|str_replace_editor|str_replace_based_edit_tool|replace)$/.test(n)) return 'edit';
  if (/^(write|write_to_file|write_file|create_file)$/.test(n)) return 'write';
  if (/^(read|read_file|view_file|view_file_outline|view_code_item|notebookread|read_many_files|view_image)$/.test(n)) return 'read';
  if (/^(grep|glob|ls|grep_search|find_by_name|list_dir|list_directory|codebase_search|search_files|list_files|toolsearch|find|search|file_search)$/.test(n)) return 'search';
  if (/^(webfetch|websearch|search_web|read_url_content|web_search|web_fetch|fetch|view_web_document_content_chunk)$/.test(n)) return 'web';
  if (/^(agent|task|sendmessage|taskoutput|spawn_agent|invoke_subagent|send_input|wait_agent)$/.test(n)) return 'agent';
  if (/^(todowrite|update_plan|update_steps|todo_write|manage_task|taskcreate|taskupdate)$/.test(n)) return 'todo';
  if (/^(askuserquestion|ask_question|request_user_input)$/.test(n)) return 'ask';
  if (n === 'artifact') return 'publish';
  if (n.startsWith('mcp__') || n.includes('.')) return 'mcp';
  return 'other';
}
const ICON: Record<Kind, string[]> = {
  run: ['M4 17l6-6-6-6', 'M12 19h8'],
  script: ['M16 18l6-6-6-6', 'M8 6l-6 6 6 6'],
  edit: ['M12 20h9', 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z'],
  write: ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M12 18v-6', 'M9 15h6'],
  read: ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M8 13h8', 'M8 17h5'],
  search: ['M4 11a7 7 0 1 0 14 0a7 7 0 1 0-14 0', 'M21 21l-4.35-4.35'],
  web: ['M2 12a10 10 0 1 0 20 0a10 10 0 1 0-20 0', 'M2 12h20', 'M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z'],
  browser: ['M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z', 'M2 9h20', 'M6 6.5h.01', 'M9 6.5h.01'],
  agent: ['M5 11h14a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2z', 'M10 5a2 2 0 1 0 4 0a2 2 0 1 0-4 0', 'M12 7v4', 'M8 16h.01', 'M16 16h.01'],
  todo: ['M3 17l2 2 4-4', 'M3 7l2 2 4-4', 'M13 6h8', 'M13 12h8', 'M13 18h8'],
  ask: ['M2 12a10 10 0 1 0 20 0a10 10 0 1 0-20 0', 'M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3', 'M12 17h.01'],
  publish: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M17 8l-5-5-5 5', 'M12 3v12'],
  wait: ['M2 12a10 10 0 1 0 20 0a10 10 0 1 0-20 0', 'M12 6v6l4 2'],
  mcp: ['M12 22v-5', 'M9 8V2', 'M15 8V2', 'M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z'],
  result: ['M9 10l-5 5 5 5', 'M20 4v7a4 4 0 0 1-4 4H4'],
  other: ['M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z'],
};
function Icon({ k }: { k: Kind }) {
  return (
    <svg className="ac-ic" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {ICON[k].map((d, i) => <path key={i} d={d} />)}
    </svg>
  );
}
const toolLabel = (name = '') => {
  if (name === 'REPL') return 'Script';
  if (name.startsWith('mcp__')) { const [, srv, ...rest] = name.split('__'); return (srv || '').replace(/^claude-in-/, '') + ' · ' + rest.join('__'); }
  return name || 'tool';
};
const baseName = (p: string) => p.replace(/\/+$/, '').split('/').pop() || p;
const pathOf = (c: ChatItem) => c.path || (/^[~/][^\s]*$/.test(c.text.trim()) ? c.text.trim() : '');
/** one line saying what a call did, for the Working strip */
function toolTitle(c: ChatItem) {
  const p = pathOf(c);
  return toolLabel(c.name) + ' ' + (p ? baseName(p) : c.text.replace(/\s+/g, ' ').trim()).slice(0, 120);
}

const PHRASE: Record<Kind, (n: number) => string> = {
  run: n => 'ran ' + n + ' command' + (n > 1 ? 's' : ''),
  script: n => 'ran ' + n + ' script' + (n > 1 ? 's' : ''),
  edit: n => 'edited ' + n + ' file' + (n > 1 ? 's' : ''),
  write: n => 'wrote ' + n + ' file' + (n > 1 ? 's' : ''),
  read: n => 'read ' + n + ' file' + (n > 1 ? 's' : ''),
  search: n => (n > 1 ? 'searched ' + n + ' times' : 'searched'),
  web: n => 'fetched ' + n + ' page' + (n > 1 ? 's' : ''),
  browser: n => n + ' browser step' + (n > 1 ? 's' : ''),
  agent: n => n + ' agent call' + (n > 1 ? 's' : ''),
  todo: () => 'updated the plan',
  ask: () => 'asked you',
  publish: n => 'published ' + n + ' artifact' + (n > 1 ? 's' : ''),
  wait: n => (n > 1 ? 'waited ' + n + ' times' : 'waited'),
  mcp: n => n + ' tool call' + (n > 1 ? 's' : ''),
  result: n => n + ' result' + (n > 1 ? 's' : ''),
  other: n => n + ' other call' + (n > 1 ? 's' : ''),
};
function groupSummary(calls: ToolCall[]) {
  const order: Kind[] = [], n = new Map<Kind, number>(), files = new Map<Kind, Set<string>>();
  for (const c of calls) {
    const k = kindOf(c.call.name);
    if (!n.has(k)) order.push(k);
    n.set(k, (n.get(k) ?? 0) + 1);
    const p = pathOf(c.call);
    if (p && (k === 'edit' || k === 'write' || k === 'read')) { if (!files.has(k)) files.set(k, new Set()); files.get(k)!.add(p); }
  }
  const s = order.map(k => PHRASE[k](files.get(k)?.size || n.get(k)!)).join(', ');
  return { kinds: order, text: s.charAt(0).toUpperCase() + s.slice(1) };
}

// ---------- rows ----------
const hhmm = (ts?: string) => {
  if (!ts) return '';
  const d = new Date(ts);
  if (isNaN(+d)) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};
/** a turn's length: "4 min", "1 h 12 min"; nothing under a minute or when unknown */
const took = (ms: number) => {
  if (!(ms >= 60000)) return '';
  const min = Math.round(ms / 60000);
  return min < 60 ? min + ' min' : Math.floor(min / 60) + ' h' + (min % 60 ? ' ' + (min % 60) + ' min' : '');
};
const fullTime = (ts?: string) => (ts && !isNaN(+new Date(ts)) ? new Date(ts).toLocaleString() : undefined);
const dayLabel = (s: string) => {
  const d = new Date(s), now = new Date();
  if (s === now.toDateString()) return 'Today';
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (s === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
};
// a block with a live preview in it must not get content-visibility (it contains, and would clip, a full-screen overlay)
const hasViz = (s: string) => /(\x60{3,}|~{3,})\s*(html?|svg|xml)\b/i.test(s);

const Block = memo(function Block({ b, term, live, meta, took }: { b: BlockT; term: string; live: boolean; meta?: string; took?: string }) {
  switch (b.kind) {
    case 'day': return <div className="ac-day"><span>{dayLabel(b.day)}</span></div>;
    case 'tools': return <ToolGroup calls={b.calls} viz={b.viz} term={term} live={live} />;
    case 'todo': return <TodoCard tc={b.tc} todos={b.todos} />;
  }
  const it = b.item;
  switch (it.role) {
    case 'user': return <UserMsg it={it} />;
    case 'assistant':
      return (
        <div className={'ac-row ac-asst' + (hasViz(it.text) ? '' : ' cv')}>
          <div className="ac-md">{renderMarkdown(it.text)}</div>
          {meta !== undefined && (
            <div className="ac-meta">
              {it.ts && <span className="ac-ts" title={fullTime(it.ts)}>{hhmm(it.ts)}</span>}
              {took && <span className="ac-took" title="How long this turn took">· {took}</span>}
              <CopyBtn text={meta} />
            </div>
          )}
        </div>
      );
    case 'thinking':
      return (
        <details className="ac-think cv">
          <summary><span className="ac-think-l">Thinking</span><span className="ac-think-pv">{it.text.replace(/\s+/g, ' ').slice(0, 160)}</span></summary>
          <div className="ac-md">{renderMarkdown(it.text)}</div>
        </details>
      );
    case 'approval':
      if (it.review) return <ApprovalCard review={it.review} text={it.text} ts={it.ts} />;
      return <div className="ac-sys" title={fullTime(it.ts)}>{it.text}</div>;
    default:
      return <div className={'ac-sys' + (it.err ? ' ac-error' : '')} title={fullTime(it.ts)}>{it.text}</div>;
  }
});

const reviewLabel = (value: string) => value.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());

function ApprovalCard({ review, text, ts }: { review: ApprovalReview; text: string; ts?: string }) {
  const status = review.outcome === 'allow' ? 'allowed' : review.outcome === 'deny' ? 'denied' : '';
  const outcome = status || review.outcome;
  return (
    <article className="ac-approval cv" aria-label="Approval review" title={fullTime(ts)}>
      <div className="ac-approval-h">
        <strong>Approval review</strong>
        <span className={'ac-approval-outcome ' + status}>{reviewLabel(outcome)}</span>
        <CopyBtn text={text} label="Copy JSON" />
      </div>
      <dl>
        <div><dt>Risk</dt><dd>{reviewLabel(review.risk_level)}</dd></div>
        <div><dt>User authorization</dt><dd>{reviewLabel(review.user_authorization)}</dd></div>
        <div className="ac-approval-rationale"><dt>Rationale</dt><dd>{review.rationale}</dd></div>
      </dl>
    </article>
  );
}

function UserMsg({ it }: { it: ChatItem }) {
  const long = it.text.length > 1200 || it.text.split('\n').length > 16;
  const [more, setMore] = useState(false);
  return (
    <div className="ac-row ac-user cv">
      <div className={'ac-bubble' + (long && !more ? ' clamp' : '')}>{it.text}</div>
      <div className="ac-meta">
        {long && <button type="button" className="ac-link" onClick={() => setMore(v => !v)}>{more ? 'Show less' : 'Show more'}</button>}
        {it.ts && <span className="ac-ts" title={fullTime(it.ts)}>{hhmm(it.ts)}</span>}
      </div>
    </div>
  );
}

const Chevron = () => (
  <svg className="ac-caret" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
    <path d="M4.5 2.5 8 6l-3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

function CopyBtn({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [ok, setOk] = useState(false);
  return (
    <button type="button" className="ac-copy" title="Copy to the clipboard"
      onClick={() => copyText(text).then(() => { setOk(true); window.setTimeout(() => setOk(false), 1400); }, () => {})}>
      {ok ? '✓ Copied' : label}
    </button>
  );
}

function TodoCard({ tc, todos }: { tc: ToolCall; todos: Todo[] }) {
  const done = todos.filter(x => x.status === 'done').length;
  return (
    <div className="ac-todo cv" title={fullTime(tc.call.ts)}>
      <div className="ac-todo-h"><Icon k="todo" /><span>Plan</span><span className="ac-todo-n">{done}/{todos.length} done</span></div>
      <ul>
        {todos.map((x, i) => (
          <li key={i} className={x.status}>
            <span className="ac-cb" aria-label={x.status}>{x.status === 'done' ? '✓' : x.status === 'skipped' ? '–' : ''}</span>
            <span>{x.text}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ToolGroup({ calls, viz, term, live }: { calls: ToolCall[]; viz: string[]; term: string; live: boolean }) {
  const [open, setOpen] = useState(false);
  const sum = useMemo(() => groupSummary(calls), [calls]);
  const failed = calls.filter(c => c.result?.err).length;
  const running = live && calls.some(c => !c.result);
  const cur = running ? [...calls].reverse().find(c => !c.result) : undefined;
  return (
    <div className={'ac-tools' + (viz.length ? '' : ' cv')}>
      {calls.length === 1 ? <ToolRow c={calls[0]} live={live} /> : (<>
        <button type="button" className={'ac-group-h' + (open ? ' open' : '')} aria-expanded={open} onClick={() => setOpen(v => !v)}>
          <span className="ac-gicons">{sum.kinds.slice(0, 4).map(k => <Icon key={k} k={k} />)}</span>
          <span className="ac-gsum">{sum.text}</span>
          {failed > 0 && <span className="ac-gfail">{failed} failed</span>}
          {cur && <span className="ac-gcur">{toolTitle(cur.call)}</span>}
          {running ? <span className="ac-spin" /> : <Chevron />}
        </button>
        {open && <div className="ac-group-b">{calls.map(c => <ToolRow key={idOf(c.call)} c={c} live={live} />)}</div>}
      </>)}
      {viz.length > 0 && <div className="ac-viz">{viz.map(p => <FileViz key={p} terminal={term} path={p} />)}</div>}
    </div>
  );
}

function ToolRow({ c, live }: { c: ToolCall; live: boolean }) {
  const [open, setOpen] = useState(false);
  const { call, result } = c;
  const k = kindOf(call.name);
  const state = result ? (result.err ? 'err' : 'ok') : live ? 'run' : 'none';
  const p = pathOf(call);
  const fileish = !!p && (k === 'read' || k === 'edit' || k === 'write' || k === 'publish');
  const summary = call.text.replace(/\s+/g, ' ').trim();
  const input = call.detail || (call.text && call.name !== 'result' ? call.text : '');
  // a short one-line input the header already shows in full (a quick Bash command): not shown again
  const echo = !!input && !input.includes('\n') && input.length <= 72 && !fileish && input.trim() === summary;
  const diff = !!input && (k === 'edit' || k === 'write' || /^\*\*\* Begin Patch|^@@ /m.test(input)) && isDiff(input);
  return (
    <div className={'ac-tool k-' + k + ' ' + state + (open ? ' open' : '')}>
      <button type="button" className="ac-tool-h" aria-expanded={open} onClick={() => setOpen(v => !v)} title={fullTime(call.ts)}>
        <span className="ac-tic"><Icon k={k} /></span>
        <span className="ac-tname">{toolLabel(call.name)}</span>
        {fileish ? (
          <span className="ac-tsum ac-tpath" title={p}><b>{baseName(p)}</b> <span>{p.slice(0, p.length - baseName(p).length).replace(/\/$/, '')}</span></span>
        ) : <span className={'ac-tsum' + (k === 'run' || k === 'script' ? ' mono' : '')}>{summary}</span>}
        <span className={'ac-tst ' + state} aria-label={state === 'run' ? 'running' : state === 'err' ? 'failed' : 'done'}>
          {state === 'run' ? <span className="ac-spin" /> : state === 'err' ? '✗' : state === 'ok' ? '✓' : ''}
        </span>
        <Chevron />
      </button>
      {open && (
        <div className="ac-tool-b">
          {input && !echo && (diff ? <DiffView text={input} /> : <pre className="ac-tin">{input}</pre>)}
          {result ? (result.text || result.err || !input ? <pre className={'ac-tout' + (result.err ? ' err' : '')}>{result.text || '(no output)'}</pre> : null)
            : <div className="ac-tnone">{live ? 'running…' : 'no result in the log'}</div>}
        </div>
      )}
    </div>
  );
}

const DIFF_HDR = /^(\+\+\+ |--- |\*\*\* |@@|diff |index )/;
function isDiff(s: string) {
  let pm = 0, other = 0;
  const ls = s.split('\n');
  for (const l of ls) {
    if (DIFF_HDR.test(l)) continue;
    if (/^[+-]/.test(l)) pm++;
    else if (l && !l.startsWith(' ')) other++;
  }
  return pm > 0 && other <= 2 + ls.length * 0.1;
}
function DiffView({ text }: { text: string }) {
  return (
    <pre className="ac-tin ac-diff">
      {text.split('\n').map((l, i) => {
        const cls = DIFF_HDR.test(l) ? 'h' : l.startsWith('+') ? 'a' : l.startsWith('-') ? 'd' : '';
        return <span key={i} className={cls}>{l + '\n'}</span>;
      })}
    </pre>
  );
}

// ---------- code blocks: copy, light tinting; html/svg as a live preview ----------
const LANG_HASH = /^(sh|bash|zsh|shell|console|py|python|rb|ruby|yaml|yml|toml|make|makefile|dockerfile|r|perl|pl|conf|ini|nix)$/i;
const LANG_DASH = /^(sql|lua|haskell|hs)$/i;
const LANG_SLASH = /^(js|jsx|ts|tsx|javascript|typescript|go|golang|c|h|cpp|c\+\+|cc|cs|csharp|java|kotlin|kt|swift|rust|rs|php|scala|dart|json5|jsonc|css|scss|less|zig|groovy|proto)$/i;
const KW = 'const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|new|class|extends|import|from|export|default|async|await|try|catch|finally|throw|typeof|instanceof|in|of|func|package|type|struct|interface|map|chan|go|defer|select|range|nil|true|false|null|undefined|None|True|False|def|lambda|pass|yield|with|as|elif|not|and|or|is|fn|pub|mut|impl|use|mod|match|enum|trait|self|this|super|static|public|private|protected|void|int|string|bool|echo|then|fi|done|esac|local|export|SELECT|FROM|WHERE|INSERT|UPDATE|DELETE|JOIN|ON|GROUP|BY|ORDER|LIMIT|AND|OR|NOT|CREATE|TABLE';
const tokRe = (lang: string) => {
  const com = LANG_HASH.test(lang) ? '#[^\\n]*' : LANG_DASH.test(lang) ? '--[^\\n]*' : LANG_SLASH.test(lang) ? '\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/' : '';
  if (!com && !/^(json)$/i.test(lang)) return null;
  return new RegExp((com ? '(' + com + ')' : '(?!)') + '|("(?:[^"\\\\\\n]|\\\\.)*"|\'(?:[^\'\\\\\\n]|\\\\.)*\'|\x60(?:[^\x60\\\\]|\\\\.)*\x60)|\\b(0x[\\da-fA-F]+|\\d[\\d_]*(?:\\.\\d+)?(?:e[+-]?\\d+)?)\\b|\\b(' + KW + ')\\b', 'g');
};
function tint(code: string, lang: string): ReactNode {
  const re = lang && code.length < 40000 ? tokRe(lang) : null;
  if (!re) return code;
  const out: ReactNode[] = [];
  let last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(code))) {
    if (m.index > last) out.push(code.slice(last, m.index));
    const cls = m[1] ? 'c' : m[2] ? 's' : m[3] ? 'n' : 'k';
    out.push(<span key={out.length} className={'t' + cls}>{m[0]}</span>);
    last = re.lastIndex;
    if (!m[0]) re.lastIndex++;
  }
  if (last < code.length) out.push(code.slice(last));
  return out;
}
function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const l = lang.toLowerCase();
  if (l === 'html' || l === 'htm') return <HtmlBlock html={code} lang="html" />;
  if (l === 'svg' || (l === 'xml' && /^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(code))) return <HtmlBlock html={code} lang="svg" />;
  return (
    <div className="ac-code">
      <div className="ac-code-h"><span>{lang || 'text'}</span><CopyBtn text={code} /></div>
      <pre><code>{tint(code, l)}</code></pre>
    </div>
  );
}

// ---------- a small, safe markdown renderer: React elements only, no HTML from the text ----------
const FENCE = /^\s{0,3}(\x60{3,}|~{3,})\s*([\w+#.-]*)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const TSEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const isTableRow = (s: string) => s.includes('|');
const startsBlock = (l: string) => FENCE.test(l) || HEADING.test(l) || HR.test(l) || LIST.test(l) || QUOTE.test(l);

// parsed once per text: a small cache, oldest out first
const mdCache = new Map<string, ReactNode[]>();
export function renderMarkdown(src: string): ReactNode[] {
  const hit = mdCache.get(src);
  if (hit) return hit;
  const out = blocks(src.replace(/\r\n?/g, '\n').split('\n'), 0);
  if (mdCache.size >= 600) mdCache.delete(mdCache.keys().next().value!);
  mdCache.set(src, out);
  return out;
}

function blocks(lines: string[], depth: number): ReactNode[] {
  const out: ReactNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    let m: RegExpMatchArray | null;
    if ((m = l.match(FENCE))) {
      const mark = m[1], lang = m[2];
      const indent = l.match(/^\s*/)![0].length;
      const body: string[] = [];
      i++;
      while (i < lines.length && !(lines[i].trim().startsWith(mark[0].repeat(mark.length)) && !lines[i].trim().slice(mark.length).trim())) {
        body.push(indent ? lines[i].replace(new RegExp('^ {0,' + indent + '}'), '') : lines[i]); i++;
      }
      i++;
      out.push(<CodeBlock key={out.length} code={body.join('\n')} lang={lang} />);
      continue;
    }
    if ((m = l.match(HEADING))) {
      const H = ('h' + Math.min(6, m[1].length + 2)) as 'h3';
      out.push(<H key={out.length} className="ac-h">{inline(m[2])}</H>); i++; continue;
    }
    if (HR.test(l)) { out.push(<hr key={out.length} />); i++; continue; }
    if (QUOTE.test(l)) {
      const body: string[] = [];
      while (i < lines.length && lines[i].trim() && (m = lines[i].match(QUOTE) ?? (body.length ? [lines[i], lines[i]] : null))) { body.push(m[1]); i++; }
      out.push(<blockquote key={out.length}>{depth < 8 ? blocks(body, depth + 1) : body.join('\n')}</blockquote>);
      continue;
    }
    if ((m = l.match(LIST)) && depth < 8) {
      const base = m[1].length, ordered = /\d/.test(m[2]);
      const start = ordered ? parseInt(m[2], 10) : 1;
      const items: string[][] = [];
      while (i < lines.length) {
        const s = lines[i];
        const lm = s.match(LIST);
        if (lm && lm[1].length <= base + 1 && /\d/.test(lm[2]) === ordered) { items.push([lm[3]]); i++; continue; }
        if (lm && lm[1].length <= base + 1) break; // the other kind of list at this level
        if (!s.trim()) {
          // a blank line: the list goes on only if what follows is indented or another item
          const nx = lines[i + 1];
          if (nx !== undefined && (/^\s{2,}\S/.test(nx) && nx.match(/^\s*/)![0].length > base || (nx.match(LIST)?.[1].length ?? -1) === base)) { items[items.length - 1].push(''); i++; continue; }
          break;
        }
        const ind = s.match(/^\s*/)![0].length;
        if (ind > base) { items[items.length - 1].push(s.slice(Math.min(ind, base + 2 + (ordered ? 1 : 0)))); i++; continue; }
        if (startsBlock(s)) break;
        items[items.length - 1].push(s.trim()); i++; // a lazy continuation line
      }
      const lis = items.map((b, k) => {
        const kids = blocks(b, depth + 1);
        // a one-paragraph item: no <p> margins
        return <li key={k}>{kids.length === 1 && isP(kids[0]) ? (kids[0] as React.ReactElement<{ children: ReactNode }>).props.children : kids}</li>;
      });
      out.push(ordered ? <ol key={out.length} start={start !== 1 ? start : undefined}>{lis}</ol> : <ul key={out.length}>{lis}</ul>);
      continue;
    }
    if (isTableRow(l) && i + 1 < lines.length && TSEP.test(lines[i + 1])) {
      const cells = (s: string) => s.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'));
      const head = cells(l);
      const align = cells(lines[i + 1]).map(c => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : undefined) as 'center' | 'right' | undefined);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && isTableRow(lines[i])) { rows.push(cells(lines[i])); i++; }
      out.push(
        <div key={out.length} className="ac-tablewrap"><table>
          <thead><tr>{head.map((c, k) => <th key={k} style={align[k] ? { textAlign: align[k] } : undefined}>{inline(c)}</th>)}</tr></thead>
          <tbody>{rows.map((r, j) => <tr key={j}>{head.map((_, k) => <td key={k} style={align[k] ? { textAlign: align[k] } : undefined}>{inline(r[k] ?? '')}</td>)}</tr>)}</tbody>
        </table></div>,
      );
      continue;
    }
    // a paragraph: until a blank line or another block
    const para: string[] = [l.trim()];
    i++;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines[i]) && !(isTableRow(lines[i]) && TSEP.test(lines[i + 1] ?? ''))) { para.push(lines[i].trim()); i++; }
    out.push(<p key={out.length}>{para.map((s, k) => <Fragment key={k}>{k > 0 && <br />}{inline(s)}</Fragment>)}</p>);
  }
  return out;
}
const isP = (n: ReactNode) => typeof n === 'object' && n !== null && 'type' in n && (n as React.ReactElement).type === 'p';

const INLINE = /(\x60+)([^\x60]|[^\x60][\s\S]*?[^\x60])\1(?!\x60)|\[([^\]\n]+)\]\(([^()\s]+(?:\([^()\s]*\))?[^()\s]*)(?:\s+"[^"]*")?\)|<(https?:\/\/[^\s>]+)>|(https?:\/\/[^\s<>()\x60]*[^\s<>()\x60.,;:!?'"*_])|\*\*(?=\S)([\s\S]*?\S)\*\*|(?<![\w])__(?=\S)([\s\S]*?\S)__(?![\w])|~~(?=\S)([\s\S]*?\S)~~|(?<![\w*])\*(?=[^\s*])([^*]*?[^\s*])\*(?![\w*])|(?<![\w])_(?=[^\s_])([^_]*?[^\s_])_(?![\w])/g;
const safeHref = (u: string) => (/^(https?:|mailto:)/i.test(u) ? u : null);

// a link to a local file, as agents write them: [Projects.tsx](file:///…/Projects.tsx#L51-L60) or [x](src/x.ts:12)
function fileRef(u: string): { path: string; lines: string } | null {
  let p = u;
  if (/^file:\/\//i.test(p)) p = p.replace(/^file:\/\//i, '');
  else if (/^[a-z][\w+.-]*:/i.test(p) || !/^[\w./~@-]/.test(p)) return null; // another scheme, or not a path
  let lines = '';
  const h = p.match(/#L(\d+)(?:-L?(\d+))?$/);
  if (h) { lines = h[2] ? h[1] + '-' + h[2] : h[1]; p = p.slice(0, h.index); }
  else { const c = p.match(/:(\d+)(?:-(\d+))?$/); if (c) { lines = c[2] ? c[1] + '-' + c[2] : c[1]; p = p.slice(0, c.index); } }
  try { p = decodeURIComponent(p); } catch { /* keep as is */ }
  return p ? { path: p, lines } : null;
}
// shown like the terminal shows it: the name (plus the lines), the full path on hover; a click copies path:line
function FileLink({ label, path, lines }: { label: string; path: string; lines: string }) {
  const [copied, setCopied] = useState(false);
  const text = lines && !/:\d+(-\d+)?$/.test(label) ? label + ':' + lines : label;
  const full = path + (lines ? ':' + lines : '');
  return (
    <button type="button" className={'ac-file' + (copied ? ' copied' : '')} title={full + ' · click to copy'}
      onClick={() => { copyText(full).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200); }, () => {}); }}>
      {text}
    </button>
  );
}

function inline(s: string, depth = 0): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0, m: RegExpExecArray | null;
  const re = new RegExp(INLINE.source, 'g');
  while ((m = re.exec(s))) {
    if (m.index > last) out.push(s.slice(last, m.index));
    const k = out.length, d = depth + 1, sub = (x: string) => (depth < 6 ? inline(x, d) : x);
    if (m[1]) out.push(<code key={k}>{m[2].replace(/^ (.*) $/, '$1')}</code>);
    else if (m[3]) {
      const h = safeHref(m[4]), f = h ? null : fileRef(m[4]);
      out.push(h ? <a key={k} href={h} target="_blank" rel="noopener noreferrer">{sub(m[3])}</a>
        : f ? <FileLink key={k} label={m[3]} {...f} /> : m[0]);
    }
    else if (m[5] || m[6]) { const u = m[5] || m[6]; out.push(<a key={k} href={u} target="_blank" rel="noopener noreferrer">{u}</a>); }
    else if (m[7] || m[8]) out.push(<strong key={k}>{sub(m[7] || m[8])}</strong>);
    else if (m[9]) out.push(<del key={k}>{sub(m[9])}</del>);
    else if (m[10] || m[11]) out.push(<em key={k}>{sub(m[10] || m[11])}</em>);
    last = re.lastIndex;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}
