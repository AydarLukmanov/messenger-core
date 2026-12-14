import { useEffect, useRef, useState } from 'react';
import { api } from '../core/api';
import { go } from '../core/router';
import { errToast, onEvent, toast } from '../core/store';
import { confirmDialog } from '../ui';
import { netName } from '../core/nets';
import type { Network } from '../core/types';
import '../css/meds.css';
import './outgoing.css';

// Outgoing (outgoing.go): messages an agent wrote with `msg send`. Nothing leaves until you press Send here;
// you can edit the text first, or discard it. Sent and discarded ones stay below as a short history.
type Item = {
  id: number; chatId: string; chatName: string; network: Network | ''; topic?: number;
  replyTo?: string; replyText?: string; replyFrom?: string;
  text: string; note?: string; task?: string; createdAt: number;
  status: 'pending' | 'sending' | 'sent' | 'failed' | 'discarded'; decidedAt?: number; error?: string; sentId?: string;
  fileName?: string; fileMime?: string; fileSize?: number;
  parts?: number; limit?: number; // a text over the network's limit goes as this many messages (network/split.go)
  emailTo?: string; subject?: string; from?: string; account?: string; // a new email (msg send --email): no chat yet
};

const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const PHOTO = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const kb = (n: number) => n < 1 << 20 ? Math.max(1, Math.round(n / 1024)) + ' KB' : (n / (1 << 20)).toFixed(1) + ' MB';

// Length: shown only when the text is over the network's limit (Telegram 4096, caption 1024):
// the server sends it as several messages, cut between paragraphs. JS length counts UTF-16 like Telegram.
function Length({ item: i, text, edited }: { item: Item; text: string; edited: boolean }) {
  const n = text.trim().length;
  if (!i.limit || n <= i.limit) return null;
  const parts = !edited && i.parts && i.parts > 1 ? i.parts + ' messages' : 'several messages';
  return <p className="og-note">{n} characters, over the limit of {i.limit}{i.fileSize ? ' for a caption' : ''}: goes as {parts}, cut between paragraphs.</p>;
}

// Attached: the picture (or file name) that goes out with the text as its caption.
function Attached({ item: i, small }: { item: Item; small?: boolean }) {
  if (!i.fileSize) return null;
  const url = '/api/outgoing/' + i.id + '/file';
  if (PHOTO.includes(i.fileMime || '')) {
    return <a className={'og-file og-pic' + (small ? ' small' : '')} href={url} target="_blank" rel="noreferrer" title={i.fileName}>
      <img src={url} alt={i.fileName || 'attached picture'} loading="lazy" />
    </a>;
  }
  return <a className="og-file og-doc" href={url} download={i.fileName}>📎 {i.fileName} <span>{kb(i.fileSize)}</span></a>;
}

const waiting = (i: Item) => i.status === 'pending' || i.status === 'failed' || i.status === 'sending';

export function Outgoing({ visible }: { visible: boolean }) {
  const [list, setList] = useState<Item[] | null>(null);
  const [problem, setProblem] = useState('');
  const [tick, setTick] = useState(0);

  useEffect(() => onEvent(ev => { if ((ev as { type: string }).type === 'outgoing') setTick(n => n + 1); }), []);
  useEffect(() => {
    if (!visible) return;
    let active = true;
    api<Item[]>('/api/outgoing').then(l => { if (active) { setList(l); setProblem(''); } }, () => { if (active) setProblem('Could not reach Messenger.'); });
    return () => { active = false; };
  }, [visible, tick]);

  const pending = list?.filter(waiting) ?? [];
  const done = list?.filter(i => !waiting(i)) ?? [];
  const reload = () => setTick(n => n + 1);

  return <section className="meds outgoing">
    <header className="meds-header">
      <h1>Outgoing{pending.length > 0 && <span className="og-count">{pending.length} to approve</span>}</h1>
      <button onClick={reload}>Refresh</button>
    </header>
    <div className="meds-content">
      {problem && <p role="status" className="meds-error">{problem}</p>}
      {!list && !problem && <p role="status">Loading…</p>}
      {list && pending.length === 0 && <div className="og-empty">
        <p><strong>Nothing waiting.</strong> When you ask an agent to write to someone, it runs <code>msg send &lt;chat&gt; "…"</code>: the message lands here instead of going out, and is sent only when you press Send.</p>
      </div>}
      {pending.map(i => <Card key={i.id} item={i} onDone={reload} />)}
      {done.length > 0 && <h2 className="og-hist">Recently decided</h2>}
      {done.map(i => <section key={i.id} className={'meds-card og-card og-done ' + i.status}>
        <div className="og-head">
          <Chat item={i} />
          <span className="og-st">{i.status === 'sent' ? '✓ Sent' : 'Discarded'}{i.decidedAt ? ' · ' + when.format(i.decidedAt) : ''}</span>
        </div>
        <Attached item={i} small />
        {i.emailTo && <p className="og-subject small">From {i.from || i.account}</p>}
        {i.subject && <p className="og-subject small"><strong>{i.subject}</strong></p>}
        {i.text && <p className="og-text small">{i.text}</p>}
      </section>)}
    </div>
  </section>;
}

function Chat({ item: i }: { item: Item }) {
  if (i.emailTo) return <span className="og-chat">
    <span className="og-to">New email to</span> <strong>{i.emailTo}</strong>
  </span>;
  return <button type="button" className="og-chat" title="Open the chat" onClick={() => go('/chat/' + encodeURIComponent(i.chatId) + (i.topic ? '?topic=' + i.topic : ''))}>
    <span className="og-to">To</span> <strong>{i.chatName || i.chatId}</strong>
    {i.network && <span className="dict-src">{netName(i.network)}</span>}
  </button>;
}

function Card({ item: i, onDone }: { item: Item; onDone: () => void }) {
  const [text, setText] = useState(i.text);
  const [busy, setBusy] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { setText(i.text); }, [i.text]);
  useEffect(() => { const a = area.current; if (a) { a.style.height = 'auto'; a.style.height = Math.min(a.scrollHeight + 2, 480) + 'px'; } }, [text]);
  const edited = text.trim() !== i.text.trim();
  const ok = !!text.trim() || !!i.fileSize; // a file may go without a caption

  const send = async () => {
    if (!ok) return;
    setBusy(true);
    try {
      await api('/api/outgoing/' + i.id + '/send', edited ? { text } : {});
      toast('Sent to ' + (i.chatName || i.chatId) + (i.emailTo ? ' from ' + (i.from || i.account) : ''));
    } catch (e) { errToast('Not sent: ')(e); }
    finally { setBusy(false); onDone(); }
  };
  const saveEdit = async () => {
    try { await api('/api/outgoing/' + i.id + '/edit', { text }); toast('Saved'); onDone(); } catch (e) { errToast('Could not save: ')(e); }
  };
  const discard = async () => {
    if (!await confirmDialog({ title: 'Discard this message?', body: 'It will not be sent to ' + (i.chatName || i.chatId) + (i.emailTo ? ' from ' + (i.from || i.account) : '') + '.', ok: 'Discard', danger: true })) return;
    try { await api('/api/outgoing/' + i.id + '/discard', {}); onDone(); } catch (e) { errToast('Could not discard: ')(e); }
  };

  return <section className={'meds-card og-card ' + i.status}>
    <div className="og-head">
      <Chat item={i} />
      <time className="og-when" dateTime={new Date(i.createdAt).toISOString()}>{when.format(i.createdAt)}</time>
    </div>
    {(i.note || i.task) && <p className="og-note">{i.note}{i.task && <span className="dict-src">task #{i.task}</span>}</p>}
    {i.emailTo && <p className="og-subject"><span className="og-to">From</span> <strong>{i.from || i.account}</strong></p>}
    {i.subject && <p className="og-subject"><span className="og-to">Subject</span> <strong>{i.subject}</strong></p>}
    {i.replyTo && <blockquote className="og-reply"><span>↩ {i.replyFrom || 'message'}</span>{(i.replyText || '').slice(0, 200)}</blockquote>}
    <Attached item={i} />
    <textarea ref={area} className="og-text" value={text} placeholder={i.fileSize ? 'Caption (optional)' : undefined} disabled={busy || i.status === 'sending'} aria-label={i.fileSize ? 'Caption (you can edit it before sending)' : 'Message text (you can edit it before sending)'}
      onChange={e => setText(e.target.value)}
      onKeyDown={e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void send(); } }} />
    <Length item={i} text={text} edited={edited} />
    {i.status === 'failed' && <p className="meds-error">Failed: {i.error}. You can try again.</p>}
    {i.status === 'sending' && <p className="og-note">Sending…</p>}
    <div className="og-actions">
      <button type="button" className="og-discard" disabled={busy} onClick={() => void discard()}>Discard</button>
      <span className="dict-sp" />
      {edited && <button type="button" disabled={busy} onClick={() => setText(i.text)}>Undo edits</button>}
      {edited && <button type="button" disabled={busy || !ok} onClick={() => void saveEdit()}>Save</button>}
      <button type="button" className="og-send" disabled={busy || !ok || i.status === 'sending'} title="Send it now (⌘/Ctrl+Enter)" onClick={() => void send()}>
        {busy ? 'Sending…' : i.status === 'failed' ? 'Retry send' : 'Send'}
      </button>
    </div>
  </section>;
}
