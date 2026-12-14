import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, chatURL } from '../core/api';
import { errToast, getState, onEvent, toast, useStore } from '../core/store';
import { Dialog, IconButton } from '../ui';
import { onEscape } from '../core/escLayers';
import type { Chat, Message } from '../core/types';
import { chatHasCap, isEmailChat, netLetter, netName, netUI } from '../core/nets';
import { acctName, clock, copyText, dayLabel, editableText, multi, shortTime } from '../core/util';
import { openAskAgent, openLinkTask } from '../projects/AskAgent';
import '../css/msgactions.css';

// Message actions (ChatView's message menu and the selection bar): Forward, Select, Delete.
// Backend: web_message_actions.go (POST /api/chats/{id}/delete and /forward), message_actions.go per network.

type SetMsgs = (f: (cur: Message[] | null) => Message[] | null) => void;
type Mode = true | string; // true: available; string: unavailable, with the reason (tooltip)
interface DeleteModes { me?: Mode; all?: Mode; trash?: boolean }

const PENDING = 'pending-';
/** Which kinds of delete the network offers for these messages. */
export function deleteModes(chat: Chat, ms: Message[]): DeleteModes {
  const accounts = getState().accounts;
  if (!chatHasCap(accounts, chat, 'delete')) return {};
  if (isEmailChat(accounts, chat)) return { trash: true };
  const mine = ms.every(m => m.fromMe);
  const now = Date.now() / 1000;
  const ui = netUI(chat.network);
  if (ui.savedChat && chat.name === ui.savedChat) return { me: true };
  const local = chat.id.slice(chat.id.indexOf(':') + 1);
  if (ui.channelPrefix && local.startsWith(ui.channelPrefix as string)) {
    return { all: mine ? true : "Only your own messages: deleting others' needs admin rights, which this app doesn't check" };
  }
  if (ui.groupPrefix && local.startsWith(ui.groupPrefix as string)) {
    return { me: true, all: mine ? true : "In groups only admins can delete others' messages for everyone" };
  }
  if (ui.revoke) return { me: true, all: true };
  const revokeHours = ui.revokeHours as number | undefined;
  if (revokeHours) {
    return {
      me: true,
      all: !mine ? 'Only your own messages can be deleted for everyone'
        : ms.some(m => now - m.ts > revokeHours * 3600) ? `Deleting for everyone is only allowed for about ${Math.round(revokeHours / 24)} days after sending` : true,
    };
  }
  return {
    me: true,
    all: mine ? true : chat.isGroup ? "Only group admins can delete others' messages for everyone" : (ui.deleteForAllOwnOnly as string || 'Only your own messages can be deleted for everyone'),
  };
}

/** Text of several messages for the clipboard: "[day time] Sender: text" per line. */
function asText(chat: Chat, ms: Message[]) {
  if (ms.length === 1) return editableText(ms[0]) || ms[0].text;
  return ms.map(m => `[${dayLabel(m.ts)} ${clock(m.ts)}] ${m.fromMe ? 'You' : m.sender || chat.name}: ${editableText(m) || m.text}`).join('\n');
}

export interface MsgActions {
  selecting: boolean;
  /** extra class for a message row (selected) */
  cls: (id: string) => string;
  /** items for the message menu */
  items: (m: Message, close: () => void) => React.ReactNode;
  /** on #msgs: in select mode a click toggles the message under it */
  onClickCapture: (e: React.MouseEvent) => void;
  /** selection bar and dialogs */
  ui: React.ReactNode;
}

export function useMsgActions(chat: Chat, msgs: Message[] | null, setMsgs: SetMsgs): MsgActions {
  const [sel, setSel] = useState<string[] | null>(null); // null: not selecting
  const [fwd, setFwd] = useState<Message[] | null>(null);
  const [del, setDel] = useState<Message[] | null>(null);
  const live = useRef(msgs);
  live.current = msgs;

  // deleted elsewhere (other device, the other side, another tab): drop or mark them
  useEffect(() => onEvent(ev => {
    if (ev.type !== 'deleted' || ev.data.chatId !== chat.id) return;
    const { ids, text } = ev.data, gone = new Set(ids);
    setMsgs(cur => cur && (text
      ? cur.map(m => (gone.has(m.id) ? { ...m, text, media: undefined, mime: undefined, fileName: undefined, reactions: undefined, edited: false } : m))
      : cur.filter(m => !gone.has(m.id))));
    setSel(s => s && s.filter(id => !gone.has(id)));
  }), [chat.id]);

  // leaving the chat for another view ends select mode (it would otherwise hold Esc and the swipe gestures)
  const mode = useStore(s => s.mode);
  useEffect(() => { if (mode !== 'chats') setSel(null); }, [mode]);

  // Esc leaves select mode (the forward / delete dialogs are ui/Dialog layers, on top of this one)
  const selecting = !!sel;
  useEffect(() => (selecting ? onEscape(() => {
    if (getState().mode !== 'chats') return false; // the chat is hidden behind another view
    setSel(null);
  }) : undefined), [selecting]);

  const pick = useCallback((ids: string[]) => (live.current || []).filter(m => ids.includes(m.id) && !m.id.startsWith(PENDING)), []);
  const copy = (ms: Message[]) => copyText(asText(chat, ms)).then(() => toast(ms.length > 1 ? `Copied ${ms.length} messages` : 'Copied'), errToast());

  const items = (m: Message, close: () => void) => {
    const it = (label: string, fn: () => void, title?: string) =>
      <button type="button" className="it" role="menuitem" title={title} onClick={() => { close(); fn(); }}>{label}</button>;
    const modes = deleteModes(chat, [m]);
    const canDelete = modes.trash || modes.me === true || modes.all === true;
    return <>
      {it('↪  Forward…', () => setFwd([m]), 'Send this message to another chat')}
      {it('☑  Select', () => setSel([m.id]), 'Select several messages to copy, forward or delete')}
      {!m.id.startsWith(PENDING) && it('📌  Link to task…', () => openLinkTask(chat, [m]), 'Attach this message to a task in ~/projects (pm link)')}
      {!m.id.startsWith(PENDING) && it('🤖  Ask agent…', () => openAskAgent([chat], [m]), 'A fresh agent reads this message and chat, picks the task and acts')}
      {canDelete && <button type="button" className="it ma-danger" role="menuitem" onClick={() => { close(); setDel([m]); }}>
        {modes.trash ? '🗑  Move to Trash…' : '🗑  Delete…'}</button>}
    </>;
  };

  const onClickCapture = (e: React.MouseEvent) => {
    if (!sel) return;
    const row = (e.target as Element).closest<HTMLElement>('[data-mid]');
    if (!row) return;
    e.preventDefault();
    e.stopPropagation();
    const id = row.dataset.mid!;
    if (id.startsWith(PENDING)) return;
    setSel(s => s && (s.includes(id) ? s.filter(x => x !== id) : [...s, id]));
  };

  const onDeleted = useCallback((ids: string[]) => {
    const gone = new Set(ids);
    setMsgs(cur => cur && cur.filter(m => !gone.has(m.id)));
    setSel(null);
  }, []);

  const chosen = sel ? pick(sel) : [];
  const selModes = deleteModes(chat, chosen);
  const ui = <>
    {sel && (
      <div className="ma-bar" role="toolbar" aria-label="Selected messages">
        <button type="button" className="x" title="Cancel selection (Esc)" aria-label="Cancel selection" onClick={() => setSel(null)}>✕</button>
        <span className="n">{chosen.length ? <><b>{chosen.length}</b><span className="ma-selw"> selected</span></> : 'Tap messages to select'}</span>
        <button type="button" disabled={!chosen.length} onClick={() => copy(chosen)}>⧉ Copy</button>
        <button type="button" disabled={!chosen.length} onClick={() => setFwd(chosen)}>↪ Forward</button>
        <button type="button" disabled={!chosen.length} title="Link to a task" onClick={() => { openLinkTask(chat, chosen); setSel(null); }}>📌 Link</button>
        <button type="button" disabled={!chosen.length} title="Ask an agent about these messages" onClick={() => { openAskAgent([chat], chosen); setSel(null); }}>🤖 Ask</button>
        <button type="button" className="ma-danger" disabled={!chosen.length || !(selModes.trash || selModes.me === true || selModes.all === true)}
          title={!chosen.length ? undefined : selModes.trash || selModes.me === true || selModes.all === true ? undefined : String(selModes.all || selModes.me || '')}
          onClick={() => setDel(chosen)}>🗑 {selModes.trash ? 'Trash' : 'Delete'}</button>
      </div>
    )}
    {fwd && <ForwardDialog from={chat} ms={fwd} close={() => setFwd(null)} done={() => { setFwd(null); setSel(null); }} />}
    {del && <DeleteDialog chat={chat} ms={del} close={() => setDel(null)} done={onDeleted} />}
  </>;

  return {
    selecting: !!sel,
    cls: id => (sel ? ' ma-selectable' + (sel.includes(id) ? ' ma-sel' : '') : ''),
    items, onClickCapture, ui,
  };
}

// ---------- dialogs ----------

/** ui/Dialog (Esc, focus trap, focus returns) with this file's look. */
function Modal({ title, close, children, wide }: { title: string; close: () => void; children: React.ReactNode; wide?: boolean }) {
  return (
    <Dialog title={title} onClose={close} overlayClass="ma-back" className="ma-dlg" wide={wide} bare>
      <div className="ma-head"><b>{title}</b><IconButton label="Close" shortcut="Esc" className="x" onClick={close}>✕</IconButton></div>
      {children}
    </Dialog>
  );
}

const preview = (ms: Message[]) => {
  const t = (editableText(ms[0]) || ms[0].text || '').replace(/\s+/g, ' ');
  return ms.length > 1 ? `${ms.length} messages` : '“' + (t.length > 90 ? t.slice(0, 90) + '…' : t) + '”';
};

function DeleteDialog({ chat, ms, close, done }: { chat: Chat; ms: Message[]; close: () => void; done: (ids: string[]) => void }) {
  const modes = deleteModes(chat, ms);
  const [busy, setBusy] = useState(false);
  const run = (forEveryone: boolean) => {
    setBusy(true);
    api<{ deleted: string[]; warning?: string }>(chatURL(chat.id, '/delete'), { ids: ms.map(m => m.id), forEveryone }).then(r => {
      done(r.deleted.length ? r.deleted : ms.map(m => m.id));
      toast(r.warning || (modes.trash ? 'Moved to Trash' : ms.length > 1 ? `Deleted ${ms.length} messages` : 'Message deleted'));
      close();
    }, e => { setBusy(false); errToast('Delete: ')(e); });
  };
  const n = ms.length > 1 ? 'these ' + ms.length + ' messages' : 'this message';
  const btn = (mode: Mode | undefined, label: string, every: boolean, danger: boolean) => mode === undefined ? null : (
    <button type="button" className={danger ? 'ma-danger' : ''} disabled={busy || mode !== true} title={mode === true ? undefined : mode}
      onClick={() => run(every)}>{label}</button>
  );
  return (
    <Modal title={modes.trash ? 'Move to Trash?' : 'Delete ' + (ms.length > 1 ? ms.length + ' messages' : 'message') + '?'} close={close}>
      <div className="ma-body">
        <div className="ma-quote">{preview(ms)}</div>
        {modes.trash
          ? <p>Moves {ms.length > 1 ? 'these emails' : 'this email'} to Gmail's Trash (Gmail deletes it for good after 30 days). Other attachments of the email go with it.</p>
          : <p>
            <b>Delete for me</b> removes {n} from your account (and this app); others still see it.
            {modes.all !== undefined && <> <b>Delete for everyone</b> removes it for all people in the chat.</>}
            {' '}This can't be undone.
          </p>}
        {typeof modes.all === 'string' && <p className="ma-note">{modes.all}.</p>}
        {typeof modes.me === 'string' && <p className="ma-note">{modes.me}.</p>}
      </div>
      <div className="ma-foot">
        <button type="button" disabled={busy} onClick={close}>Cancel</button>
        {modes.trash ? <button type="button" className="ma-danger" disabled={busy} onClick={() => run(false)}>Move to Trash</button> : <>
          {btn(modes.me, 'Delete for me', false, modes.all === undefined)}
          {btn(modes.all, 'Delete for everyone', true, true)}
        </>}
      </div>
    </Modal>
  );
}

/** How a forward from chat a to chat b goes out: the network's own forward, or a copy (and why). */
function forwardKind(a: Chat, b: Chat): { native: boolean; note: string } {
  const accounts = getState().accounts;
  if (a.account === b.account && chatHasCap(accounts, a, 'forward')) return { native: true, note: 'Forwarded with the “Forwarded” label, like in the app.' };
  const why = a.network !== b.network ? 'another messenger' : a.account !== b.account ? 'another account' : netName(a.network) + " forwards can't be made from here";
  const media = chatHasCap(accounts, b, 'files') ? 'Pictures and files are uploaded again.'
    : isEmailChat(accounts, b) ? 'Only the text goes into the email thread (as a reply).'
      : 'Pictures are uploaded again; other files and stickers are skipped.';
  return { native: false, note: `Sent as a new message (${why}): no “Forwarded” label. ${media}` };
}

function ForwardDialog({ from, ms, close, done }: { from: Chat; ms: Message[]; close: () => void; done: () => void }) {
  const chats = useStore(s => s.chats), accounts = useStore(s => s.accounts);
  const [q, setQ] = useState('');
  const [to, setTo] = useState<Chat | null>(null);
  const [busy, setBusy] = useState(false);
  const [cur, setCur] = useState(0);
  const list = useMemo(() => {
    const t = q.trim().toLowerCase();
    return chats.filter(c => !t || (c.name || c.id).toLowerCase().includes(t))
      .sort((a, b) => (a.id === from.id ? -1 : b.id === from.id ? 1 : 0) || (a.archived ? 1 : 0) - (b.archived ? 1 : 0) || b.lastTs - a.lastTs)
      .slice(0, 200);
  }, [chats, q, from.id]);
  useEffect(() => setCur(0), [q]);
  const acct = (c: Chat) => (multi(accounts, c.network) && acctName(accounts, accounts.find(a => a.id === c.account))) || netName(c.network); // "Telegram · @alice"
  // the picker row: the network shows in its badge, so only the account (when there are several) and the time
  const rowTag = (c: Chat) => [multi(accounts, c.network) ? accounts.find(a => a.id === c.account)?.label || c.account : '', c.lastTs ? shortTime(c.lastTs) : ''].filter(Boolean).join(' · ');
  const send = () => {
    if (!to) return;
    setBusy(true);
    api<{ messages: Message[]; skipped: string[]; native: boolean }>(chatURL(from.id, '/forward'), { ids: ms.map(m => m.id), to: to.id }).then(r => {
      const n = r.messages.length;
      toast((n ? `Forwarded ${n > 1 ? n + ' messages' : ''} to ${to.name || to.id}`.replace('  ', ' ') : 'Nothing was forwarded')
        + (r.skipped.length ? ' · not sent: ' + r.skipped.join(', ') : ''));
      done();
    }, e => { setBusy(false); errToast('Forward: ')(e); });
  };
  if (to) {
    const k = forwardKind(from, to);
    return (
      <Modal title="Forward" close={close}>
        <div className="ma-body">
          <div className="ma-quote">{preview(ms)}</div>
          <p>to <b>{to.name || to.id}</b> <span className="ma-tag">{acct(to)}</span></p>
          <p className="ma-note">{k.note}</p>
        </div>
        <div className="ma-foot">
          <button type="button" disabled={busy} onClick={() => setTo(null)}>‹ Back</button>
          <button type="button" className="primary" disabled={busy} autoFocus onClick={send}>{busy ? 'Sending…' : 'Forward'}</button>
        </div>
      </Modal>
    );
  }
  return (
    <Modal title={'Forward ' + (ms.length > 1 ? ms.length + ' messages' : 'message') + ' to…'} close={close} wide>
      <div className="ma-body">
        <input type="search" autoFocus placeholder="Search chats" aria-label="Search chats" value={q} onChange={e => setQ(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setCur(i => Math.min(list.length - 1, i + 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setCur(i => Math.max(0, i - 1)); }
            else if (e.key === 'Enter' && list[cur]) { e.preventDefault(); setTo(list[cur]); }
          }} />
        <div className="ma-chats" role="listbox">
          {!list.length && <div className="ma-note">No chats found</div>}
          {list.map((c, i) => (
            <button key={c.id} type="button" role="option" aria-selected={i === cur} className={'ma-chat' + (i === cur ? ' cur' : '')}
              onMouseEnter={() => setCur(i)} onClick={() => setTo(c)}>
              <span className={'ma-net ' + c.network}>{netLetter(c.network)}</span>
              <span className="nm">{c.name || c.id}{c.id === from.id && <span className="ma-tag">this chat</span>}</span>
              <span className="ma-tag">{rowTag(c)}</span>
            </button>
          ))}
        </div>
      </div>
    </Modal>
  );
}
