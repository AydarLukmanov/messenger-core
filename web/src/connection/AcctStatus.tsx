import { useEffect, useState } from 'react';
import { api } from '../core/api';
import { errToast, showAccount, toast, useStore } from '../core/store';
import type { Account, Chat } from '../core/types';
import { netName, netUI } from '../core/nets';
import { acctName, inNode } from '../core/util';
import './connection.css';

// Per-account sync status where you read and write: a line under the chat header and a strip on top of
// the chat list, for accounts that are connecting, syncing history, disconnected (with the reason) or
// signed out, with Reconnect / Sign in. The nav already shows a short state word next to each account.

/** When each account entered its current state (this page's view of it). */
const since = new Map<string, { state: string; at: number }>();
function track(list: Account[]) {
  for (const a of list) {
    const s = since.get(a.id);
    if (!s || s.state !== a.state) since.set(a.id, { state: a.state, at: Date.now() });
  }
}
track(useStore.getState().accounts);
useStore.subscribe((s, p) => { if (s.accounts !== p.accounts) track(s.accounts); });

const QUIET = 8000; // a short "connecting…" (a reconnect, a server restart) isn't worth a bar
const LOGIN = new Set(['qr', 'scanned', 'need_phone', 'need_code', 'need_password', 'need_login', 'logged_out', 'pair_failed']);

export interface Problem {
  a: Account;
  kind: 'sync' | 'connecting' | 'down' | 'login';
  text: string; // what is wrong, short
  reason?: string; // the network's own error text
  action?: 'reconnect' | 'open';
}

/** What to tell about an account, or null when it is fine (or quietly reconnecting for a moment). */
export function problemOf(a: Account, now = Date.now()): Problem | null {
  const st = a.state;
  if (st === 'connected') return a.syncing ? { a, kind: 'sync', text: (netUI(a.network).syncLabel as string) || 'syncing chats…' } : null;
  if (st === 'disabled') return null;
  if (st === 'replaced') return { a, kind: 'down', text: (netUI(a.network).replacedBanner as string) || 'opened on another computer', action: 'reconnect' };
  if (LOGIN.has(st)) return { a, kind: 'login', text: 'needs sign-in', reason: a.error, action: 'open' };
  if (st === 'connecting') {
    const s = since.get(a.id);
    if (s && now - s.at < QUIET) return null;
    return { a, kind: 'connecting', text: 'connecting…', reason: a.error, action: 'reconnect' };
  }
  return { a, kind: 'down', text: st === 'error' ? 'disconnected' : st === 'disconnected' ? 'offline' : st, reason: a.error, action: 'reconnect' };
}

/** Re-renders every few seconds while some account is connecting (the quiet period ends). */
function useTick(on: boolean) {
  const [, set] = useState(0);
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => set(n => n + 1), 3000);
    return () => clearInterval(t);
  }, [on]);
}

export async function reconnectAccount(a: Account) {
  try {
    await api('/api/accounts/' + encodeURIComponent(a.id) + '/reconnect', {});
    toast('Reconnecting ' + netName(a.network) + '…');
  } catch (e) { errToast('Reconnect: ')(e); }
}

function Action({ p }: { p: Problem }) {
  if (p.action === 'open') return <button type="button" className="cn-btn" onClick={() => showAccount(p.a.id)}>Sign in</button>;
  if (p.action !== 'reconnect') return null;
  const tip = (p.kind === 'connecting' && (netUI(p.a.network).reconnectTip as string)) || 'Try to connect again now';
  return <button type="button" className="cn-btn" title={tip} onClick={() => void reconnectAccount(p.a)}>Reconnect</button>;
}

const icon = (p: Problem) => (p.kind === 'sync' || p.kind === 'connecting' ? <span className="cn-spin" aria-hidden="true" /> : <span className="cn-dot" aria-hidden="true" />);

/** Under the chat header: this chat's account isn't (fully) connected, so what you see may be out of date. */
export function ChatAcctStatus({ chat }: { chat: Chat }) {
  const a = useStore(s => s.accounts.find(x => x.id === chat.account));
  useTick(a?.state === 'connecting');
  const p = a && problemOf(a);
  if (!p) return null;
  const accounts = useStore.getState().accounts;
  const what = p.kind === 'sync' ? 'Older messages may still be arriving.'
    : p.kind === 'login' ? 'New messages will not arrive until you sign in again.'
    : 'New messages arrive and sends go out once it is back.';
  return (
    <div className={'cn-acct ' + p.kind} role="status" title={p.reason}>
      {icon(p)}
      <span className="cn-txt"><b>{acctName(accounts, p.a)}</b> {p.text}{p.reason && p.kind !== 'sync' ? ': ' + p.reason : ''} <span className="cn-sub">{what}</span></span>
      <Action p={p} />
    </div>
  );
}

/** On top of the chat list: the accounts of the selected messenger that need attention. */
export function AcctStrip() {
  const accounts = useStore(s => s.accounts), sel = useStore(s => s.sel);
  useTick(accounts.some(a => a.state === 'connecting'));
  const list = accounts.filter(a => inNode({ network: a.network, account: a.id } as Chat, sel.net, sel.acct))
    .map(a => problemOf(a)).filter((p): p is Problem => !!p);
  if (!list.length) return null;
  return (
    <div className="cn-strip" role="status">
      {list.map(p => (
        <div key={p.a.id} className={'cn-row ' + p.kind} title={p.reason ? acctName(accounts, p.a) + ': ' + p.reason : undefined}>
          {icon(p)}
          <span className="cn-txt"><b>{acctName(accounts, p.a)}</b> · {p.text}</span>
          <Action p={p} />
        </div>
      ))}
    </div>
  );
}
