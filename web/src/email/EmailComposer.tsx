import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { chatURL, postForm } from '../core/api';
import { isSendKey, sendHint } from '../core/prefs';
import { toast } from '../core/store';
import type { Chat, Message } from '../core/types';
import { isTouch } from '../core/util';
import { bodyOf, peopleSummary, useAnswer, useEmails, type AnswerMode, type EmailMeta } from './EmailView';

// The composer of a Gmail thread: Reply all / Reply / Forward, editable To / Cc (and Subject when
// forwarding), any number of attachments (sent as one multipart email, POST /api/chats/{id}/email,
// gmail_reply.go). A plain "Reply all" without attachments goes the quick way (ChatView's sendText:
// shown at once with 🕓, Retry on failure).

interface Props {
  chat: Chat;
  replying: Message | null; // ↩ on an email: answer that one
  setReplying: (m: Message | null) => void;
  sendText?: (text: string, replyTo: Message | null) => void;
  attach?: React.MutableRefObject<((f: File) => void) | null>;
  onSent: (m: Message) => void;
}

const draftKey = (chatId: string) => 'draft:' + chatId; // the same key as Composer.tsx: the chat list shows "Draft:"
const loadDraft = (k: string) => { try { return localStorage.getItem(k) || ''; } catch { return ''; } };
const saveDraft = (k: string, v: string) => { try { if (v.trim()) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch { /* private mode */ } };
const MAX = 25 << 20;
const fmtBytes = (n: number) => (n < 1024 ? n + ' B' : n < 1 << 20 ? (n / 1024).toFixed(1) + ' KB' : (n / (1 << 20)).toFixed(1) + ' MB');
const MODES: [AnswerMode, string, string][] = [
  ['all', 'Reply all', 'Answer everyone on the email'],
  ['reply', 'Reply', 'Answer only the sender'],
  ['forward', 'Forward', 'Send the email on to someone else (with its attachments)'],
];

export function EmailComposer({ chat, replying, setReplying, sendText, attach, onSent }: Props) {
  const draft = draftKey(chat.id);
  const thread = useEmails(s => s.threads[chat.id]);
  const answer = useAnswer();
  const seenAnswer = useRef(answer.n); // a card's Reply / Forward from before this composer existed doesn't count
  const [text, setText] = useState(() => loadDraft(draft));
  const [mode, setMode] = useState<AnswerMode>('all');
  const [base, setBase] = useState(''); // id of the email answered; '' = the latest
  const [to, setTo] = useState(''), [cc, setCc] = useState(''), [subject, setSubject] = useState('');
  const [edited, setEdited] = useState(false); // To / Cc / Subject typed by hand
  const [editRcpt, setEditRcpt] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [keepFiles, setKeepFiles] = useState(true);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null), fileInput = useRef<HTMLInputElement>(null);
  const focus = () => input.current?.focus();

  const emails = thread?.emails || [];
  const target: EmailMeta | undefined = (base && emails.find(e => e.id === base)) || emails[emails.length - 1];

  useEffect(() => saveDraft(draft, text), [text]);
  useLayoutEffect(() => { // grow with the text
    const t = input.current!;
    t.style.height = '';
    if (text) t.style.height = Math.min(t.scrollHeight, 240) + 'px';
  }, [text]);
  useEffect(() => { if (!isTouch.matches) focus(); }, []);
  // ↩ on a message (hover button, menu): answer that email
  useEffect(() => { if (replying) { setBase(replying.id); focus(); } }, [replying]);
  // Reply / Reply all / Forward on an email card
  useEffect(() => {
    if (answer.n === seenAnswer.current || answer.chatId !== chat.id) return;
    seenAnswer.current = answer.n;
    setMode(answer.mode); setBase(answer.base); setEdited(false); setEditRcpt(answer.mode === 'forward');
    focus();
  }, [answer.n]);
  // recipients follow the mode and the email answered, until typed by hand
  useEffect(() => {
    if (edited || !target) return;
    if (mode === 'forward') { setTo(''); setCc(''); setSubject(/^fwd?:/i.test(target.subject) ? target.subject : 'Fwd: ' + target.subject); return; }
    const r = mode === 'all' ? target.replyAll : target.reply;
    setTo(r.to.join(', ')); setCc((r.cc || []).join(', ')); setSubject('');
  }, [mode, target?.id, edited, thread]);

  const pick = (md: AnswerMode) => { setMode(md); setEdited(false); setEditRcpt(md === 'forward'); };
  const addFiles = (list: File[]) => {
    if (!list.length) return;
    setFiles(cur => {
      const next = [...cur, ...list];
      if (next.reduce((n, f) => n + f.size, 0) > MAX) { toast('Gmail takes at most 25 MB of attachments per email'); return cur; }
      return next;
    });
    focus();
  };
  if (attach) attach.current = f => addFiles([f]);

  const reset = () => {
    setText(''); setFiles([]); setReplying(null); setBase(''); setMode('all'); setEdited(false); setEditRcpt(false); setKeepFiles(true);
  };
  const send = async () => {
    const body = text.trim();
    if (busy) return;
    if (mode === 'forward' && !to.trim()) { setEditRcpt(true); toast('Who should get it? Fill in To'); return; }
    if (mode !== 'forward' && !body && !files.length) return;
    if (mode !== 'forward' && !to.trim() && thread) { setEditRcpt(true); toast('No recipients: fill in To'); return; }
    // the quick way: a plain reply-all to the latest email (or to the one ↩ was clicked on)
    const quick = mode === 'all' && !files.length && !edited && sendText && (!base || base === replying?.id);
    if (quick) { sendText!(body, replying); reset(); return; }
    const form = new FormData();
    form.append('mode', mode);
    if (target) form.append('replyTo', target.id);
    if (edited || mode === 'forward') { form.append('to', to); form.append('cc', cc); }
    if (mode === 'forward') { form.append('subject', subject); form.append('keepFiles', keepFiles ? '1' : '0'); }
    form.append('text', body);
    files.forEach(f => form.append('file', f, f.name));
    setBusy(true);
    toast(mode === 'forward' ? 'Forwarding…' : files.length ? 'Sending email with ' + files.length + ' attachment(s)…' : 'Sending…');
    try {
      const m = await postForm<Message>(chatURL(chat.id, '/email'), form);
      reset();
      if (mode === 'forward') toast('Forwarded. It shows up in the thread after the next Gmail sync.');
      else { toast(''); onSent(m); }
    } catch (e) {
      toast('Send failed: ' + (e as Error).message, { kind: 'error' });
    } finally { setBusy(false); }
  };

  const onKeyDown = (e: React.KeyboardEvent) => { if (isSendKey(e)) { e.preventDefault(); send(); } };
  const rcptLine = (list: string, label: string) => {
    const a = list.split(/[,;]/).map(x => x.trim().replace(/^.*<([^>]+)>$/, '$1')).filter(Boolean);
    return a.length ? <span className="ec-r"><span className="ec-k">{label}</span> {peopleSummary(thread, a, 4)}</span> : null;
  };
  const who = target ? (target.fromMe ? 'your email' : (target.sender || target.from[0] || 'the email').split(/\s+/)[0] + "'s email") : '';
  const origAtts = mode === 'forward' ? target?.attachments?.length || 0 : 0;
  const empty = mode === 'forward' ? !to.trim() : !text.trim() && !files.length;

  return (
    <form id="compose" className="ec" onSubmit={e => { e.preventDefault(); send(); }}
      onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
      onDrop={e => { const l = [...e.dataTransfer.files]; if (l.length) { e.preventDefault(); addFiles(l); } }}>
      <div className="ec-top">
        <span className="ec-modes" role="radiogroup" aria-label="Answer as">
          {MODES.map(([md, label, title]) => (
            <button key={md} type="button" role="radio" aria-checked={mode === md} className={mode === md ? 'on' : ''} title={title}
              onClick={() => pick(md)}>{label}</button>
          ))}
        </span>
        {target && <span className="ec-base" title={bodyOf(replying?.id === target.id ? replying.text : '') || undefined}>
          {mode === 'forward' ? '↪' : '↩'} {who} · {new Date(target.ts * 1000).toLocaleDateString([], { day: 'numeric', month: 'short' })}
          {(base || replying) && <button type="button" className="ec-x" title="Answer the latest email instead"
            onClick={() => { setBase(''); setReplying(null); setEdited(false); }}>✕</button>}
        </span>}
      </div>
      {editRcpt ? (
        <div className="ec-fields">
          <label><span>To</span><input value={to} placeholder="name@example.com, …" autoFocus={mode === 'forward'}
            onChange={e => { setTo(e.target.value); setEdited(true); }} /></label>
          <label><span>Cc</span><input value={cc} onChange={e => { setCc(e.target.value); setEdited(true); }} /></label>
          {mode === 'forward' && <label><span>Subject</span><input value={subject} onChange={e => { setSubject(e.target.value); setEdited(true); }} /></label>}
          {origAtts > 0 && <label className="ec-keep"><input type="checkbox" checked={keepFiles} onChange={e => setKeepFiles(e.target.checked)} />
            Include the original's {origAtts === 1 ? 'attachment' : origAtts + ' attachments'}</label>}
          {mode !== 'forward' && <button type="button" className="ec-link" onClick={() => { setEdited(false); setEditRcpt(false); }}>reset</button>}
        </div>
      ) : (
        <button type="button" className="ec-rcpt" title="Change the recipients" onClick={() => setEditRcpt(true)}>
          {rcptLine(to, 'To') || <span className="ec-k">To: nobody yet</span>}{rcptLine(cc, 'Cc')}<span className="ec-edit">edit</span>
        </button>
      )}
      {files.length > 0 && (
        <div className="ec-files">
          {files.map((f, i) => (
            <span key={i} className="filechip" title={f.name}>📄 {f.name} ({fmtBytes(f.size)})
              <button type="button" title="Remove" aria-label={'Remove ' + f.name} onClick={() => setFiles(l => l.filter((_, j) => j !== i))}>✕</button></span>
          ))}
        </div>
      )}
      <input ref={fileInput} type="file" multiple style={{ display: 'none' }}
        onChange={e => { const l = [...(e.target.files || [])]; e.target.value = ''; addFiles(l); }} />
      <button type="button" id="filebtn" title="Attach files (up to 25 MB in all)" aria-label="Attach files" onClick={() => fileInput.current?.click()}>📎</button>
      <textarea id="input" ref={input} rows={1} value={text} aria-label="Email text"
        title={isTouch.matches ? undefined : sendHint() + ' · drop files to attach them'}
        placeholder={mode === 'forward' ? 'Add a note (optional)…' : mode === 'all' ? 'Reply to all…' : 'Reply…'}
        enterKeyHint={isTouch.matches ? 'enter' : 'send'} onChange={e => setText(e.target.value)} onKeyDown={onKeyDown}
        onPaste={e => { const l = [...e.clipboardData.files]; if (l.length) { e.preventDefault(); addFiles(l); } }} />
      <button className="primary" disabled={busy || empty} onMouseDown={e => e.preventDefault()}
        title={isTouch.matches ? undefined : (mode === 'forward' ? 'Forward' : 'Send') + ' (Enter)'}>{busy ? '…' : mode === 'forward' ? 'Forward' : 'Send'}</button>
    </form>
  );
}

