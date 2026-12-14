import { create } from 'zustand';
import { api } from './api';
import { startConnection } from '../connection/connection';
import { reuseRows } from './reuse';
import type { HerdrSummary } from '../agents/herdrClient';
import { showToast, type ToastOpts } from '../ui/toast';
import type { Account, Chat, Folder, NetInfo, Network, Sel, ServerEvent } from './types';
import { loadSpaces } from './spaces';
import { setNetworks } from './nets';

/** What the main pane shows. topic: 0 = the whole chat, -1 = a forum's topic list, >0 = that forum topic. */
export interface Open {
  key: number; // changes on every open, so views reset
  chat: Chat;
  topic: number;
  topicTitle?: string;
  jump?: { ts?: number; id: string; backLabel?: string; back?: () => void }; // highlight and scroll to this message
}

export type Mode = string;

interface State {
  accounts: Account[];
  networks: NetInfo[];
  chats: Chat[];
  sel: Sel;
  mode: Mode; // core views ('chats', 'stream', 'activity', 'projects', 'agents', 'meds', 'usage', 'dictations', 'outgoing') + plugin views
  prevMode: Mode | null; // the previous workspace, for quick flip (Alt+`)
  subpaths: Record<string, string>; // per-plugin-view URL subpath (e.g. Drive folder ID)
  agent: string; // the selected herdr terminal's address (Agents.tsx)
  herdr: HerdrSummary | null | undefined; // agent counts for the menu; null = herdr not running, undefined = not loaded
  open: Open | null;
  search: string;
  navOpen: boolean; // phone: the nav drawer
  dialog: { kind: 'add' } | { kind: 'account'; id: string } | null; // opened by the user
  dismissed: ReadonlySet<string>; // login prompts the user closed (see AccountDialog)
  viewer: string; // image URL shown full screen
  authEnabled: boolean;
}

const ALL: Sel = { net: '', acct: '', folder: 'all' };
function savedSel(): Sel {
  try { return { ...ALL, ...JSON.parse(localStorage.getItem('nav') || '{}') }; } catch { return ALL; }
}

function savedAgent() {
  try { return localStorage.getItem('hd.sel') ?? ''; } catch { return ''; }
}

function savedAccounts(): Account[] {
  try {
    const a = JSON.parse(localStorage.getItem('accounts') || '[]');
    return Array.isArray(a) ? a : [];
  } catch { return []; }
}

function savedNetworks(): NetInfo[] {
  try {
    const n = JSON.parse(localStorage.getItem('networks') || '[]');
    if (Array.isArray(n)) { setNetworks(n); return n; }
    return [];
  } catch { return []; }
}

export const useStore = create<State>(() => ({
  accounts: savedAccounts(), networks: savedNetworks(), chats: [], sel: savedSel(), mode: 'chats', prevMode: null, subpaths: {}, agent: savedAgent(), open: null, search: '', navOpen: false,
  dialog: null, dismissed: new Set(), viewer: '', authEnabled: false, herdr: undefined,
}));
const set = useStore.setState, get = useStore.getState;
export { set as setState, get as getState };

/** The toast line at the top (ui/toast.tsx); opts.action adds a button such as Undo. */
export function toast(msg: string, opts?: ToastOpts) {
  showToast(msg, opts);
}
export const errToast = (prefix = '') => (e: unknown) => toast(prefix + (e instanceof Error ? e.message : String(e)), { kind: 'error' });

// keep sel pointing at a node that exists (accounts come and go)
function fixSel(sel: Sel, accounts: Account[]): Sel {
  if (!accounts.length) return sel;
  if (sel.acct && !accounts.some(a => a.id === sel.acct)) return ALL;
  const accs = accounts.filter(a => a.network === sel.net);
  if (sel.net && !accs.length) return ALL;
  if (sel.net && !sel.acct && accs.length === 1) return { ...sel, acct: accs[0].id };
  return sel;
}

let statusRetry = 0;
export async function loadStatus() {
  try {
    const { accounts, networks, authEnabled } = await api<{ accounts: Account[]; networks?: NetInfo[]; authEnabled?: boolean }>('/api/status');
    clearTimeout(statusRetry);
    statusRetry = 0;
    const list = Array.isArray(accounts) ? accounts : [];
    const nets = Array.isArray(networks) ? networks : [];
    setNetworks(nets);
    try {
      localStorage.setItem('accounts', JSON.stringify(list));
      localStorage.setItem('networks', JSON.stringify(nets));
    } catch { /* private mode */ }
    set(s => ({ accounts: list, networks: nets, authEnabled: !!authEnabled, sel: fixSel(s.sel, list) }));
  } catch (e) {
    errToast('Accounts: ')(e);
    clearTimeout(statusRetry);
    statusRetry = window.setTimeout(() => { loadStatus().catch(ignore); }, 3000);
    throw e;
  }
}
/** Chat changes shown before the server has them (an archive/delete waiting behind Undo, chatUndo.ts); null = hidden. */
export const chatOverrides = new Map<string, Partial<Chat> | null>();
const withOverrides = (list: Chat[]) => (chatOverrides.size
  ? list.flatMap(c => { const o = chatOverrides.get(c.id); return o === undefined ? [c] : o ? [{ ...c, ...o }] : []; }) : list);
export async function loadChats() {
  const chats = withOverrides(await api<Chat[]>('/api/chats'));
  set(s => ({ chats: reuseRows(s.chats, chats) })); // unchanged chats keep their objects: their rows don't re-render (reuse.ts)
}

/** Switch between parallel workspaces while keeping every workspace's state intact. */
export function switchMode(mode: Mode) {
  set(s => ({
    mode,
    prevMode: s.mode !== mode ? s.mode : s.prevMode,
    navOpen: false,
  }));
}

/** Flip between the current workspace and the previous one (defaults to Messages ↔ Agents). */
export function togglePrevMode() {
  const s = get();
  const next: Mode = s.prevMode && s.prevMode !== s.mode ? s.prevMode : (s.mode === 'agents' ? 'chats' : 'agents');
  switchMode(next);
}

export function select(net: Network | '', acct: string, folder: Folder) {
  const sel = { net, acct, folder };
  set(s => {
    const mode = s.mode === 'stream' ? 'stream' : 'chats';
    return { sel, navOpen: false, mode, prevMode: s.mode !== mode ? s.mode : s.prevMode };
  });
  try { localStorage.setItem('nav', JSON.stringify(sel)); } catch { /* private mode */ }
}

let openKey = 0;
export function openChat(chat: Chat, topic = chat.isForum ? -1 : 0, topicTitle?: string, jump?: Open['jump']) {
  set(s => ({
    mode: 'chats',
    prevMode: s.mode !== 'chats' ? s.mode : s.prevMode,
    open: { key: ++openKey, chat, topic, topicTitle, jump },
    chats: s.chats.map(c => (c.id === chat.id && c.unread ? { ...c, unread: 0 } : c)),
  }));
}
/** Back to the chat list (phone), nothing open. */
export const closeMain = () => set({ mode: 'chats', open: null });

export const showAccount = (id: string) => set({ navOpen: false, dialog: { kind: 'account', id } });

// ---------- live events ----------
type Listener = (ev: ServerEvent) => void;
const listeners = new Set<Listener>();
/** Subscribe to server events; returns the unsubscribe function (fits useEffect). */
export function onEvent(fn: Listener) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** Hand an event to every view, as if the server had sent it. */
export function emit(ev: ServerEvent) {
  for (const fn of listeners) fn(ev);
}

let chatsTimer = 0;
const ignore = () => {};
export function connectEvents() {
  void loadSpaces();
  loadStatus().catch(ignore);
  loadChats().catch(ignore);
  // the link itself (reconnects, the offline banner, catch-up) lives in connection.ts
  startConnection({ open: () => { void loadSpaces(); loadStatus().catch(ignore); loadChats().catch(ignore); }, message: data => {
    const ev: ServerEvent | { type: 'spaces' } = JSON.parse(data);
    if (ev.type === 'spaces') { void loadSpaces(); return; }
    if (ev.type === 'status') { void loadSpaces(); loadStatus().catch(ignore); }
    if (ev.type === 'chats' || ev.type === 'message') {
      clearTimeout(chatsTimer);
      chatsTimer = window.setTimeout(() => loadChats().catch(ignore), 300);
    }
    emit(ev);
  } });
}
