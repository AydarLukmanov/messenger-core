import { useEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { api } from '../core/api';
import { isEditable } from '../phone/keyboard';
import { confirmDialog } from '../ui';
import { errToast, getState, loadChats, openChat, toast, useStore } from '../core/store';
import type { Account, Chat, Network } from '../core/types';
import { hasCap, netLetter, netName } from '../core/nets';
import { acctName, hue, initials } from '../core/util';
import './contacts.css';
import { onEscape } from '../core/escLayers';

// "✎ New": start a chat with a contact (WhatsApp, Telegram, Zalo) or write a new email (Gmail).
// Server side: web_contacts.go (GET /api/contacts, POST /api/contacts/open, POST /api/gm/compose).

/** Someone a chat can be started with (web_contacts.go Contact). */
export interface Contact {
  account: string;
  network: Network;
  id: string;
  name: string;
  detail?: string;
  chatId?: string;
  isGroup?: boolean;
  global?: boolean;
  disabled?: boolean;
}

type Tab = 'chat' | 'email';
const useNC = create<{ tab: Tab | null; to: string; acct: string }>(() => ({ tab: null, to: '', acct: '' }));
/** Open the dialog; to pre-fills the email's recipients, acct picks the account. */
export const showNewChat = (tab: Tab = 'chat', to = '', acct = '') => useNC.setState({ tab, to, acct });
const close = () => useNC.setState({ tab: null, to: '' });

const usable = (a: Account) => a.state === 'connected';

/** Open (creating it when new) the chat with a contact. */
export async function openContact(c: Pick<Contact, 'account' | 'id' | 'name' | 'chatId'>) {
  const known = c.chatId && getState().chats.find(x => x.id === c.chatId);
  if (known) { openChat(known); return; }
  const chat = await api<Chat>('/api/contacts/open', { account: c.account, id: c.id, name: c.name });
  openChat(chat);
}

export function NewChatButton() {
  return <button id="newchat" type="button" title="New chat or email (N)" aria-label="New chat" onClick={() => showNewChat()}>✎</button>;
}

export function NewChatDialog() {
  const tab = useNC(s => s.tab);
  const accounts = useStore(s => s.accounts);
  const emailAccounts = accounts.filter(a => hasCap(a, 'email'));

  // N (outside a text box) opens the dialog; Esc closes it before anything else sees the key
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (useNC.getState().tab) return; // Esc: onEscape below
      if ((e.key === 'n' || e.key === 'N') && !e.defaultPrevented && !isEditable(document.activeElement) && !getState().dialog
        && !document.querySelector('[aria-modal="true"]')) {
        e.preventDefault();
        showNewChat();
      }
    };
    addEventListener('keydown', key, true);
    return () => removeEventListener('keydown', key, true);
  }, []);

  useEffect(() => (tab ? onEscape(close) : undefined), [!!tab]);

  if (!tab) return null;
  const tabBtn = (t: Tab, label: string, disabled = false, why = '') => (
    <button type="button" role="tab" aria-selected={tab === t} className={'nc-tab' + (tab === t ? ' on' : '')} disabled={disabled}
      title={disabled ? why : undefined} onClick={() => useNC.setState({ tab: t })}>{label}</button>
  );
  return (
    <div className="nc-ov" onMouseDown={e => { if (e.target === e.currentTarget) close(); }}>
      <div className="nc-card" role="dialog" aria-modal="true" aria-label={tab === 'email' ? 'New email' : 'New chat'}>
        <div className="nc-head">
          <div className="nc-tabs" role="tablist">
            {tabBtn('chat', '💬 New chat')}
            {tabBtn('email', '✉️ New email', !emailAccounts.length, 'Add an email account first')}
          </div>
          <button type="button" className="nc-x" title="Close (Esc)" aria-label="Close" onClick={close}>✕</button>
        </div>
        {tab === 'chat' ? <ContactPicker /> : <EmailForm />}
      </div>
    </div>
  );
}

function ContactPicker() {
  const accounts = useStore(s => s.accounts), chats = useStore(s => s.chats);
  const preset = useNC(s => s.acct);
  const sources = accounts.filter(a => hasCap(a, 'contacts'));
  const [acct, setAcct] = useState(preset && sources.some(a => a.id === preset) ? preset : '');
  const [q, setQ] = useState('');
  const [res, setRes] = useState<{ q: string; acct: string; contacts: Contact[]; errors: Record<string, string> } | null>(null);
  const [busy, setBusy] = useState(false);
  const [sel, setSel] = useState(0);
  const [opening, setOpening] = useState('');
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let stale = false;
    setBusy(true);
    const t = window.setTimeout(() => {
      const p = new URLSearchParams({ q: q.trim() });
      if (acct) p.set('account', acct);
      api<{ contacts: Contact[]; errors: Record<string, string> }>('/api/contacts?' + p)
        .then(r => { if (!stale) setRes({ q, acct, contacts: r.contacts || [], errors: r.errors || {} }); })
        .catch(e => { if (!stale) setRes({ q, acct, contacts: [], errors: { '': e instanceof Error ? e.message : String(e) } }); })
        .finally(() => { if (!stale) setBusy(false); });
    }, q.trim() ? 350 : 0);
    return () => { stale = true; clearTimeout(t); };
  }, [q, acct]);

  // existing chats whose name matches come first (any network, Gmail threads too)
  const ql = q.trim().toLowerCase();
  const chatHits = useMemo(() => !ql ? [] : chats
    .filter(c => (!acct || c.account === acct) && (c.name || '').toLowerCase().includes(ql)).slice(0, 6), [chats, ql, acct]);
  const hitIds = new Set(chatHits.map(c => c.id));
  const contacts = (res?.contacts || []).filter(c => !c.chatId || !hitIds.has(c.chatId));
  const rows: ({ kind: 'chat'; chat: Chat } | { kind: 'contact'; c: Contact })[] = [
    ...chatHits.map(chat => ({ kind: 'chat' as const, chat })),
    ...contacts.map(c => ({ kind: 'contact' as const, c })),
  ];
  useEffect(() => { setSel(0); }, [q, acct]);
  useEffect(() => { list.current?.querySelector('.nc-row.sel')?.scrollIntoView({ block: 'nearest' }); }, [sel]);

  const multiAcct = (net: Network) => accounts.filter(a => a.network === net).length > 1;
  const pick = (i: number) => {
    const r = rows[i];
    if (!r) return;
    if (r.kind === 'chat') { openChat(r.chat); close(); return; }
    if (r.c.disabled || opening) return;
    setOpening(r.c.account + r.c.id);
    openContact(r.c).then(close, errToast("Couldn't open the chat: ")).finally(() => setOpening(''));
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setSel(i => Math.min(rows.length - 1, i + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel(i => Math.max(0, i - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); pick(sel); }
  };
  const errs = Object.entries(res?.errors || {});
  const acctLabel = (id: string) => acctName(accounts, accounts.find(a => a.id === id)) || id;
  const offline = sources.filter(a => !usable(a));

  return (
    <div className="nc-body">
      <div className="nc-search">
        <input autoFocus type="search" value={q} placeholder="Name, @username or phone number" aria-label="Search contacts"
          onChange={e => setQ(e.target.value)} onKeyDown={onKey} />
        <select value={acct} onChange={e => setAcct(e.target.value)} aria-label="Account" title="Search in this account">
          <option value="">All accounts</option>
          {sources.map(a => <option key={a.id} value={a.id} disabled={!usable(a)}>{acctName(accounts, a)}{usable(a) ? '' : ' (offline)'}</option>)}
        </select>
      </div>
      <div className="nc-hint">
        Telegram: contacts, @usernames and public groups · WhatsApp: contacts or any phone number (with country code) · Zalo: friends or a phone number
      </div>
      <div className="nc-list" ref={list} role="listbox" aria-label="Results">
        {rows.map((r, i) => {
          const isChat = r.kind === 'chat';
          const name = isChat ? r.chat.name || r.chat.id : r.c.name;
          const net = isChat ? r.chat.network : r.c.network;
          const account = isChat ? r.chat.account : r.c.account;
          const id = isChat ? r.chat.id : r.c.account + ':' + r.c.id;
          const disabled = !isChat && r.c.disabled;
          const detail = isChat ? (r.chat.isGroup ? 'group · ' : '') + 'existing chat' : (r.c.detail || '') + (r.c.global ? (r.c.detail ? ' · ' : '') + 'not in contacts' : '');
          return (
            <div key={id} role="option" aria-selected={i === sel} aria-disabled={disabled || undefined}
              className={'nc-row' + (i === sel ? ' sel' : '') + (disabled ? ' off' : '')}
              title={disabled ? r.c.detail : undefined}
              onMouseEnter={() => setSel(i)} onClick={() => pick(i)}>
              <div className="nc-av" style={{ background: `hsl(${hue(isChat ? r.chat.id : r.c.chatId || r.c.id)} 40% 38%)` }} aria-hidden="true">
                {initials(name)}<span className={'net ' + net}>{netLetter(net)}</span>
              </div>
              <div className="nc-meta">
                <div className="nc-name">{name}</div>
                <div className="nc-det">{detail}{multiAcct(net) ? ' · ' + acctLabel(account) : !isChat && !acct ? ' · ' + netName(net) : ''}</div>
              </div>
              {opening === id && <span className="nc-spin">…</span>}
            </div>
          );
        })}
        {!rows.length && <div className="nc-empty">
          {busy ? 'Searching…' : !sources.length ? 'No WhatsApp, Telegram or Zalo account yet' : q.trim() ? 'Nobody found' : 'No contacts'}
        </div>}
        {busy && rows.length > 0 && <div className="nc-empty small">Searching…</div>}
      </div>
      {(errs.length > 0 || offline.length > 0) && <div className="nc-errs">
        {errs.map(([id, e]) => <div key={id}>{id ? acctLabel(id) + ': ' : ''}{e}</div>)}
        {offline.filter(a => !res?.errors?.[a.id]).map(a => <div key={a.id}>{acctName(accounts, a)}: not connected</div>)}
      </div>}
    </div>
  );
}

function EmailForm() {
  const accounts = useStore(s => s.accounts).filter(a => hasCap(a, 'email'));
  const preset = useNC(s => s.to), presetAcct = useNC(s => s.acct);
  const [from, setFrom] = useState(() => (accounts.find(a => a.id === presetAcct) || accounts.find(usable) || accounts[0])?.id || '');
  const [to, setTo] = useState(preset);
  const [cc, setCc] = useState('');
  const [showCc, setShowCc] = useState(false);
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState('');
  const acc = accounts.find(a => a.id === from);
  const ready = !!acc && usable(acc);

  const send = async () => {
    if (sending) return;
    if (!to.trim()) { setErr('Add at least one recipient'); return; }
    if (!subject.trim() && !body.trim()) { setErr('The email is empty'); return; }
    if (!subject.trim() && !await confirmDialog({ title: 'Send without a subject?', body: 'The email has no subject line.', ok: 'Send anyway' })) return;
    setSending(true);
    setErr('');
    try {
      const r = await api<{ ok: boolean; chat?: Chat; pending?: boolean }>('/api/compose', { account: from, to, cc, subject, body });
      close();
      loadChats().catch(() => {});
      if (r.chat) { openChat(r.chat); toast('Email sent'); }
      else toast('Email sent. Its thread shows up in the list after the next Gmail sync.');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); }
  };
  return (
    <form className="nc-body nc-mail" onSubmit={e => { e.preventDefault(); send(); }} onKeyDown={onKey}>
      {accounts.length > 1 && <label>From
        <select value={from} onChange={e => setFrom(e.target.value)}>
          {accounts.map(a => <option key={a.id} value={a.id} disabled={!usable(a)}>{a.label || a.id}{usable(a) ? '' : ' (not signed in)'}</option>)}
        </select>
      </label>}
      <label>To
        <span className="nc-row2">
          <input autoFocus={!preset} type="text" value={to} placeholder="name@example.com, …" onChange={e => setTo(e.target.value)} />
          {!showCc && <button type="button" className="nc-link" onClick={() => setShowCc(true)}>Cc</button>}
        </span>
      </label>
      {showCc && <label>Cc<input type="text" value={cc} placeholder="name@example.com, …" onChange={e => setCc(e.target.value)} /></label>}
      <label>Subject<input autoFocus={!!preset} type="text" value={subject} onChange={e => setSubject(e.target.value)} /></label>
      <textarea value={body} placeholder="Message" aria-label="Message" rows={10} onChange={e => setBody(e.target.value)} />
      {err && <div className="err">{err}</div>}
      {!ready && <div className="err">{acc ? 'This Gmail account is not connected (' + acc.state + ')' : 'No Gmail account'}</div>}
      <div className="nc-actions">
        <span className="nc-hint">{acc ? 'From ' + (acc.label || acc.id) + ' · plain text · ⌘/Ctrl+Enter sends' : ''}</span>
        <button type="submit" className="primary" disabled={sending || !ready}>{sending ? 'Sending…' : 'Send'}</button>
      </div>
    </form>
  );
}
