import { select, useStore } from '../core/store';
import { useSpaces } from '../core/spaces';
import type { Network } from '../core/types';
import { netName } from '../core/nets';
import './chatlist.css';

// Quick filter chips above the chat list: every messenger, then the accounts of the selected one (when it
// has several), and Unread. The same selection as the left panel (store.sel), one click away.
export function ChatFilters() {
  const accounts = useStore(s => s.accounts), networks = useStore(s => s.networks), sel = useStore(s => s.sel);
  const chats = useStore(s => s.chats);
  const match = useSpaces(s => s.match);
  const unread = chats.filter(c => match(c) && c.unread > 0 && !c.archived);
  const netOrder = Array.from(new Set([...networks.map(n => n.id), ...accounts.map(a => a.network)]));
  const nets = netOrder.filter(n => accounts.some(a => a.network === n));
  if (accounts.length < 2) return null; // one account: use the folder filters in the sidebar
  const accs = sel.net ? accounts.filter(a => a.network === sel.net) : [];
  const count = (net: Network | '', acct = '') => unread.filter(c => (!net || c.network === net) && (!acct || c.account === acct)).length;
  const folder = sel.folder === 'unread' ? 'all' : sel.folder;
  const chip = (key: string, label: string, on: boolean, pick: () => void, title: string, n = 0, cls = '') => (
    <button key={key} type="button" className={'cf-chip' + (on ? ' on' : '') + cls} aria-pressed={on} title={title} onClick={pick}>
      {label}{n > 0 && <span className="cf-n">{n > 99 ? '99+' : n}</span>}
    </button>
  );
  return (
    <div className="cf" role="toolbar" aria-label="Filter chats">
      {chip('all', 'All', !sel.net, () => select('', '', sel.folder), 'Chats of every messenger', count(''))}
      {nets.map(n => chip(n, netName(n), sel.net === n && (!sel.acct || accs.length < 2), () => select(n, '', sel.folder),
        'Only ' + netName(n) + ' chats', count(n), ' ' + n))}
      {accs.length > 1 && accs.map(a => chip('a:' + a.id, a.label || a.id, sel.acct === a.id, () => select(a.network, sel.acct === a.id ? '' : a.id, sel.folder),
        'Only the chats of ' + netName(a.network) + ' · ' + (a.label || a.id), count(a.network, a.id), ' acct'))}
      {chip('unread', 'Unread', sel.folder === 'unread', () => select(sel.net, sel.acct, sel.folder === 'unread' ? folder : 'unread'),
        sel.folder === 'unread' ? 'Show all chats again' : 'Only chats with unread messages', 0, ' cf-unread')}
    </div>
  );
}
