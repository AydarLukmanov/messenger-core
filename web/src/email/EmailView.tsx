import { useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { api, chatURL, msgURL } from '../core/api';
import { Media } from '../chat/Media';
import { errToast, onEvent } from '../core/store';
import type { Chat, Message } from '../core/types';
import { hue, initials } from '../core/util';
import './email.css';

// Gmail threads as emails (gmail_reply.go, web_email.go): each email is a card with From / To / Cc,
// date, star, its attachments and Reply / Reply all / Forward; older emails of a long thread fold into
// one line; the email can be shown as designed (sanitized HTML in a sandboxed frame) with its quoted
// history folded away.

export interface EmailMeta {
  id: string;
  ts: number;
  sender: string;
  fromMe: boolean;
  from: string[];
  to: string[];
  cc?: string[];
  subject: string;
  hasBody: boolean;
  reply: { to: string[]; cc?: string[] };
  replyAll: { to: string[]; cc?: string[] };
  attachments?: { id: string; name: string; mime?: string; media: string }[];
}
export interface EmailThread { me: string; emails: EmailMeta[]; names: Record<string, string> }
interface Labels { labels: string[]; starred: string[] }

interface EmailState {
  threads: Record<string, EmailThread | undefined>;
  labels: Record<string, Labels | undefined>;
  open: Record<string, boolean | undefined>; // email id → unfolded (true) / folded (false) by hand
}
export const useEmails = create<EmailState>(() => ({ threads: {}, labels: {}, open: {} }));
const set = useEmails.setState;

const loading = new Set<string>();
const reloadTimers = new Map<string, number>();
let listening = false;

/** Loads (or reloads) the per-email headers of a thread. */
export function loadThread(chatId: string) {
  listen();
  if (loading.has(chatId)) return;
  loading.add(chatId);
  api<EmailThread>(chatURL(chatId, '/emails')).then(
    t => set(s => ({ threads: { ...s.threads, [chatId]: t } })),
    e => console.warn('email thread:', e),
  ).finally(() => loading.delete(chatId));
}

/** Loads the Gmail labels and stars of a thread (asks Gmail; quietly nothing when offline). */
export function loadLabels(chatId: string) {
  api<Labels>(chatURL(chatId, '/emaillabels')).then(l => set(s => ({ labels: { ...s.labels, [chatId]: l } })), () => {});
}

function listen() {
  if (listening) return;
  listening = true;
  onEvent(ev => {
    if (ev.type !== 'message' && ev.type !== 'deleted') return;
    const chatId = (ev.data as { chatId?: string }).chatId;
    if (!chatId || !useEmails.getState().threads[chatId]) return;
    clearTimeout(reloadTimers.get(chatId));
    reloadTimers.set(chatId, window.setTimeout(() => loadThread(chatId), 600));
  });
}

function useThread(chatId: string) {
  const t = useEmails(s => s.threads[chatId]);
  useEffect(() => { if (!useEmails.getState().threads[chatId]) loadThread(chatId); }, [chatId]);
  return t;
}

/** "<id>#2" → "<id>": the email an attachment row belongs to. */
export const emailParent = (id: string) => /^(.+)#\d+$/.exec(id)?.[1];

/** True for an attachment row that its email's card already shows (ChatView then skips the row). */
export function useFoldedAttachment(email: boolean | undefined, m: Message) {
  return useEmails(s => {
    if (!email || !m.media) return false;
    const p = emailParent(m.id);
    return !!p && !!s.threads[m.chatId]?.emails.some(e => e.id === p && e.attachments?.some(a => a.id === m.id));
  });
}

/** The chat list's preview of a thread: the text without the "✉️ subject" line (the subject is the chat's name). */
export function emailPreview(text: string) {
  const t = text.startsWith('✉️ ') && text.includes('\n\n') ? text.slice(text.indexOf('\n\n') + 2) : text;
  return t.replace(/\s+/g, ' ').trim();
}

/** The email's own text: without the "✉️ subject" line the chat view adds. */
export const bodyOf = (text: string) => (text.startsWith('✉️ ') && text.includes('\n\n') ? text.slice(text.indexOf('\n\n') + 2) : text === '(no text)' ? '' : text);

// ---------- answering (the composer listens: EmailComposer.tsx) ----------

export type AnswerMode = 'all' | 'reply' | 'forward';
interface Answer { chatId: string; mode: AnswerMode; base: string; n: number }
export const useAnswer = create<Answer>(() => ({ chatId: '', mode: 'all', base: '', n: 0 }));
export const startAnswer = (chatId: string, mode: AnswerMode, base: string) =>
  useAnswer.setState(s => ({ chatId, mode, base, n: s.n + 1 }));

// ---------- names ----------

const cutAddr = (a: string) => a.replace(/@.*/, '');
export function personName(t: EmailThread | undefined, addr: string, short = false) {
  if (t && addr.toLowerCase() === t.me.toLowerCase()) return 'me';
  const n = t?.names[addr.toLowerCase()];
  if (n) return short ? n.split(/\s+/)[0] : n;
  return short ? cutAddr(addr) : addr;
}
export function peopleSummary(t: EmailThread | undefined, list: string[], max = 3) {
  const names = list.map(a => personName(t, a, list.length > 1));
  return names.length > max ? names.slice(0, max).join(', ') + ' +' + (names.length - max) : names.join(', ');
}

const fullDate = (ts: number) => new Date(ts * 1000).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
function cardDate(ts: number) {
  const d = new Date(ts * 1000), now = new Date();
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return time;
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' }) + ', ' + time;
}

// ---------- the card ----------

const LONG = 1400; // characters: longer emails show their start with "Show the whole email"
const VIEW_KEY = 'emailView';
const loadView = () => { try { return localStorage.getItem(VIEW_KEY) === 'html'; } catch { return false; } };
const saveView = (html: boolean) => { try { localStorage.setItem(VIEW_KEY, html ? 'html' : 'text'); } catch { /* private mode */ } };

/** One email of a Gmail thread (replaces the chat bubble's text). */
export function EmailCard({ m, LinkText }: { m: Message; LinkText: (p: { text: string }) => React.ReactNode }) {
  const t = useThread(m.chatId);
  const meta = t?.emails.find(e => e.id === m.id);
  const idx = t && meta ? t.emails.indexOf(meta) : -1;
  const starred = useEmails(s => !!s.labels[m.chatId]?.starred.includes(m.id));
  const handOpen = useEmails(s => s.open[m.id]);
  const canStar = useEmails(s => !!s.labels[m.chatId]) && !!meta?.hasBody; // labels came from Gmail: it is reachable
  // a long thread folds its older emails to one line each, like Gmail
  const folded = handOpen === undefined ? !!t && t.emails.length >= 3 && idx >= 0 && idx < t.emails.length - 1 : !handOpen;
  const [details, setDetails] = useState(false);
  const [whole, setWhole] = useState(false);
  const [html, setHtml] = useState(loadView);
  const body = bodyOf(m.text);
  const name = m.fromMe ? 'You' : m.sender || meta?.from[0] || 'Unknown';
  const addr = meta?.from[0] && meta.from[0].toLowerCase() !== name.toLowerCase() ? meta.from[0] : '';
  const unfold = (on: boolean) => set(s => ({ open: { ...s.open, [m.id]: on } }));
  const star = (e: React.MouseEvent) => {
    e.stopPropagation();
    const on = !starred;
    const patch = (v: boolean) => set(s => {
      const l = s.labels[m.chatId] || { labels: [], starred: [] };
      return { labels: { ...s.labels, [m.chatId]: { ...l, starred: v ? [...l.starred, m.id] : l.starred.filter(x => x !== m.id) } } };
    });
    patch(on);
    api(chatURL(m.chatId, '/messages/' + encodeURIComponent(m.id) + '/star'), { on }).catch(err => { patch(!on); errToast('Star: ')(err); });
  };
  const to = meta ? [...meta.to, ...(meta.cc || [])] : [];
  const atts = meta?.attachments || [];

  if (folded) {
    return (
      <div className="em-card folded" role="button" tabIndex={0} title="Show this email" onClick={() => unfold(true)}
        onKeyDown={e => { if (e.key === 'Enter') unfold(true); }}>
        <span className="em-av" style={{ background: `hsl(${hue(name)} 45% 42%)` }} aria-hidden="true">{initials(name)}</span>
        <span className="em-fname">{name}</span>
        <span className="em-snip">{body.replace(/\s+/g, ' ').slice(0, 200) || '(no text)'}</span>
        {atts.length > 0 && <span className="em-clip" title={atts.length + ' attachment(s)'}>📎</span>}
        {starred && <span className="em-star on" aria-label="starred">★</span>}
        <span className="em-date" title={fullDate(m.ts)}>{cardDate(m.ts)}</span>
      </div>
    );
  }
  return (
    <div className="em-card">
      <div className="em-head">
        <span className="em-av" style={{ background: `hsl(${hue(name)} 45% 42%)` }} aria-hidden="true">{initials(name)}</span>
        <div className="em-who">
          <div className="em-from"><b>{name}</b>{addr && <span className="em-addr"> &lt;{addr}&gt;</span>}</div>
          {to.length > 0 && (
            <button type="button" className="em-to" aria-expanded={details} title="Show the details" onClick={() => setDetails(d => !d)}>
              to {peopleSummary(t, to)} <span className="em-caret">{details ? '▴' : '▾'}</span>
            </button>
          )}
        </div>
        <span className="em-date" title={fullDate(m.ts)}>{cardDate(m.ts)}</span>
        {canStar && <button type="button" className={'em-star' + (starred ? ' on' : '')} title={starred ? 'Starred in Gmail (click to unstar)' : 'Star in Gmail'}
          aria-pressed={starred} onClick={star}>{starred ? '★' : '☆'}</button>}
        {t && t.emails.length >= 3 && idx < t.emails.length - 1 && (
          <button type="button" className="em-fold" title="Fold this email" aria-label="Fold this email" onClick={() => unfold(false)}>▴</button>
        )}
      </div>
      {details && meta && (
        <table className="em-details"><tbody>
          <tr><th>From</th><td>{meta.from.map(a => (t?.names[a.toLowerCase()] ? t.names[a.toLowerCase()] + ' <' + a + '>' : a)).join(', ') || name}</td></tr>
          {meta.to.length > 0 && <tr><th>To</th><td>{meta.to.join(', ')}</td></tr>}
          {meta.cc && meta.cc.length > 0 && <tr><th>Cc</th><td>{meta.cc.join(', ')}</td></tr>}
          <tr><th>Date</th><td>{fullDate(m.ts)}</td></tr>
          {meta.subject && <tr><th>Subject</th><td>{meta.subject}</td></tr>}
        </tbody></table>
      )}
      {html && meta?.hasBody
        ? <EmailFrame m={m} onText={() => { setHtml(false); saveView(false); }} />
        : <>
          <div className={'em-body' + (!whole && body.length > LONG ? ' clamp' : '')}><LinkText text={body || '(no text)'} /></div>
          {!whole && body.length > LONG && <button type="button" className="em-link" onClick={() => setWhole(true)}>Show the whole email</button>}
        </>}
      {atts.length > 0 && (
        <div className="em-atts">
          <div className="em-atts-h">📎 {atts.length === 1 ? '1 attachment' : atts.length + ' attachments'}</div>
          {atts.map(a => (
            <div key={a.id} className="em-att">
              <Media m={{ chatId: m.chatId, id: a.id, sender: m.sender, fromMe: m.fromMe, text: '📎 ' + a.name, ts: m.ts, media: a.media as Message['media'], mime: a.mime, fileName: a.name }} />
            </div>
          ))}
        </div>
      )}
      <div className="em-acts">
        <button type="button" onClick={() => startAnswer(m.chatId, 'reply', m.id)} title="Answer only the sender">↩ Reply</button>
        <button type="button" onClick={() => startAnswer(m.chatId, 'all', m.id)} title="Answer everyone on this email">↩ Reply all</button>
        <button type="button" onClick={() => startAnswer(m.chatId, 'forward', m.id)} title="Send this email on to someone">↪ Forward</button>
        <span className="grow" />
        {meta?.hasBody && !html && <button type="button" className="em-view" title="Show this email as designed (layout, pictures)"
          onClick={() => { setHtml(true); saveView(true); }}>view as email</button>}
      </div>
    </div>
  );
}

// quoted history in email HTML: Gmail, Apple Mail / Thunderbird, Yahoo, Outlook
const QUOTED = '.gmail_quote, blockquote[type="cite"], .yahoo_quoted, #divRplyFwdMsg, #appendonsend';
const HIDE_QUOTED = '.gmail_quote,blockquote[type="cite"],.yahoo_quoted,#divRplyFwdMsg,#divRplyFwdMsg~*,#appendonsend~*{display:none!important}';

/** The email as designed, in an iframe that can't run scripts (sandbox without allow-scripts + the
 * server's CSP). Remote images stay off until "Show images"; quoted history is folded. */
function EmailFrame({ m, onText }: { m: Message; onText: () => void }) {
  const [images, setImages] = useState(false);
  const [blocked, setBlocked] = useState(0);
  const [height, setHeight] = useState(0);
  const [failed, setFailed] = useState(false);
  const [quoted, setQuoted] = useState(false); // the email has quoted history
  const [showQuoted, setShowQuoted] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const ro = useRef<ResizeObserver | null>(null);
  useEffect(() => () => ro.current?.disconnect(), []);
  const applyQuoted = (d: Document, show: boolean) => {
    let st = d.getElementById('em-hide-quoted');
    if (show) st?.remove();
    else if (!st) { st = d.createElement('style'); st.id = 'em-hide-quoted'; st.textContent = HIDE_QUOTED; d.head?.appendChild(st); }
  };
  useEffect(() => { const d = frame.current?.contentDocument; if (d && quoted) applyQuoted(d, showQuoted); }, [showQuoted, quoted]);
  const loaded = () => {
    ro.current?.disconnect();
    const d = frame.current?.contentDocument;
    const meta = d?.querySelector<HTMLMetaElement>('meta[name="blocked-images"]');
    if (!d || !meta) { setFailed(true); return; } // the server answered with an error
    setBlocked(+meta.content || 0);
    const q = !!d.querySelector(QUOTED);
    setQuoted(q);
    if (q) applyQuoted(d, showQuoted);
    const fit = () => setHeight(Math.ceil(d.documentElement.scrollHeight));
    fit();
    ro.current = new ResizeObserver(fit);
    ro.current.observe(d.body || d.documentElement);
    [300, 1500, 4000].forEach(t => setTimeout(fit, t)); // late images
  };
  if (failed) {
    return <div className="em-bar"><span className="em-err">Couldn't load the email.</span>
      <button type="button" onClick={() => setFailed(false)}>Retry</button><button type="button" onClick={onText}>Text only</button></div>;
  }
  return <>
    <iframe ref={frame} className="em-frame" title="Email" loading="lazy" onLoad={loaded} style={{ height: height || 120 }}
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" referrerPolicy="no-referrer"
      src={msgURL(m, 'email') + (images ? '?images=1' : '')} />
    <div className="em-bar">
      {quoted && <button type="button" title={showQuoted ? 'Hide the quoted earlier emails' : 'Show the quoted earlier emails'}
        onClick={() => setShowQuoted(v => !v)}>{showQuoted ? 'hide quoted text' : '··· show quoted text'}</button>}
      {blocked > 0 && !images && <button type="button" title="Remote images can tell the sender you opened the email"
        onClick={() => setImages(true)}>show images ({blocked})</button>}
      <span className="grow" />
      <button type="button" onClick={onText}>text only</button>
    </div>
  </>;
}

// ---------- the chat header: labels, unfold / fold all ----------

/** Beside the thread's name in the chat header: its Gmail labels, how many emails, unfold / fold all. */
export function EmailHeadExtras({ chat }: { chat: Chat }) {
  const t = useThread(chat.id);
  const labels = useEmails(s => s.labels[chat.id]?.labels);
  const anyFolded = useEmails(s => {
    const th = s.threads[chat.id];
    if (!th || th.emails.length < 3) return false;
    return th.emails.slice(0, -1).some(e => s.open[e.id] !== true);
  });
  useEffect(() => { loadLabels(chat.id); }, [chat.id]);
  if (!t) return null;
  const n = t.emails.length;
  const all = (open: boolean) => set(s => {
    const o = { ...s.open };
    t.emails.forEach(e => { o[e.id] = open; });
    return { open: o };
  });
  return (
    <span className="em-headx">
      {labels?.map(l => <span key={l} className={'em-label' + (l === 'Important' ? ' imp' : '')} title={'Gmail label: ' + l}>{l}</span>)}
      {n > 1 && <span className="em-count" title={n + ' emails in this thread'}>{n} emails</span>}
      {n >= 3 && <button type="button" className="em-link" onClick={() => all(anyFolded)}
        title={anyFolded ? 'Show every email of the thread' : 'Fold the older emails'}>{anyFolded ? 'Expand all' : 'Collapse all'}</button>}
    </span>
  );
}
