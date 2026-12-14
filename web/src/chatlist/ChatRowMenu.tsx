import { useState } from 'react';
import { api, chatURL } from '../core/api';
import { closeMain, errToast, getState, loadChats, setState, toast } from '../core/store';
import { chatHasCap, isEmailChat, netUI } from '../core/nets';
import type { Chat } from '../core/types';
import { create } from 'zustand';
import './chatactions.css';
import { delayChatAction } from '../connection/chatUndo';
import { Menu, confirmDialog } from '../ui';
import { showSpaces } from '../core/lazy';
import { askAboutChat } from '../projects/AskAgent';

// Chat management: mute, pin, archive, mark read, delete/leave (web_chatactions.go). Used by the chat
// header's ⋯ menu (ChatActionItems) and by the right-click / long-press menu on chat-list rows.

type Kind = 'mute' | 'unmute' | 'pin' | 'unpin' | 'archive' | 'unarchive' | 'read' | 'delete';

const synced = (c: Chat, what: string) => {
  const accounts = getState().accounts;
  if (!chatHasCap(accounts, c, 'manage')) return false;
  if (isEmailChat(accounts, c)) return what === 'archive' || what === 'read' || what === 'delete';
  return what === 'mute' || what === 'pin' || what === 'archive' || what === 'read' || what === 'delete';
};

/** Muted now (the server only sends mutedUntil while a mute lasts; -1 = forever). */
export const isMuted = (c: Chat) => !!c.mutedUntil && (c.mutedUntil < 0 || c.mutedUntil * 1000 > Date.now());

/** Pinned chats first; otherwise keeps the order (newest first). */
export const pinnedFirst = (list: Chat[]) => list.some(c => c.pinned) ? [...list.filter(c => c.pinned), ...list.filter(c => !c.pinned)] : list;

const isBroadcast = (c: Chat) => {
  const suf = netUI(c.network).broadcastSuffix as string | undefined;
  return !!suf && c.id.endsWith(suf);
};
const isSavedChat = (c: Chat) => {
  const saved = netUI(c.network).savedChat as string | undefined;
  return !!saved && c.name === saved && !c.isGroup;
};

function patchChat(id: string, p: Partial<Chat> | null) {
  setState(s => ({ chats: p ? s.chats.map(c => (c.id === id ? { ...c, ...p } : c)) : s.chats.filter(c => c.id !== id) }));
  const open = getState().open;
  if (open?.chat.id === id) {
    if (p) setState({ open: { ...open, chat: { ...open.chat, ...p } } });
    else closeMain();
  }
}

const DONE: Record<Kind, string> = {
  mute: 'Muted', unmute: 'Unmuted', pin: 'Pinned', unpin: 'Unpinned', archive: 'Archived', unarchive: 'Moved out of the archive',
  read: 'Marked as read', delete: 'Deleted',
};

/** Runs an action: shows it at once, then asks the server (which tells the network) and undoes on failure. */
export async function chatAction(c: Chat, kind: Kind, extra: { until?: number; revoke?: boolean; now?: boolean } = {}): Promise<void> {
  // archive / delete wait 5 s behind an Undo toast before the network hears of them (chatUndo.ts)
  if (!extra.now && (kind === 'archive' || kind === 'unarchive' || kind === 'delete'))
    return delayChatAction(c, kind, { until: extra.until ?? 0, revoke: !!extra.revoke }, (): Promise<void> => chatAction(c, kind, { ...extra, now: true }));
  const optimistic: Partial<Chat> | null =
    kind === 'mute' ? { mutedUntil: extra.until && extra.until > 0 ? extra.until : -1 }
      : kind === 'unmute' ? { mutedUntil: 0 }
      : kind === 'pin' || kind === 'unpin' ? { pinned: kind === 'pin' }
      : kind === 'archive' || kind === 'unarchive' ? { archived: kind === 'archive' }
      : kind === 'read' ? { unread: 0 }
      : null;
  const prev = getState().chats.find(x => x.id === c.id) || c;
  // undo puts back only the fields this action changed (messages that arrived meanwhile stay), also in the open chat
  const undo = optimistic && Object.fromEntries(Object.keys(optimistic).map(k => [k, prev[k as keyof Chat]])) as Partial<Chat>;
  if (kind !== 'delete') patchChat(c.id, optimistic);
  try {
    const r = await api<{ ok: boolean; synced: boolean }>(chatURL(c.id, '/manage'), { kind, until: extra.until ?? 0, revoke: !!extra.revoke });
    if (kind === 'delete') patchChat(c.id, null);
    toast(DONE[kind] + (r.synced ? '' : ' (in this app only)'));
  } catch (e) {
    if (undo) patchChat(c.id, undo);
    errToast(VERB[kind] + ' failed: ')(e);
    loadChats().catch(() => {});
  }
}

const VERB: Record<Kind, string> = {
  mute: 'Mute', unmute: 'Unmute', pin: 'Pin', unpin: 'Unpin', archive: 'Archive', unarchive: 'Unarchive', read: 'Mark as read', delete: 'Delete',
};

const MUTE_FOR: [string, number][] = [['For 1 hour', 3600], ['For 8 hours', 8 * 3600], ['For 1 day', 86400], ['For 1 week', 7 * 86400], ['Until I turn it back on', 0]];

function deleteLabel(c: Chat) {
  const ui = netUI(c.network);
  if (ui.deleteChat?.label) return ui.deleteChat.label as string;
  return c.isGroup ? (ui.leaveGroup as string || 'Leave and delete') : 'Delete chat';
}

function confirmDelete(c: Chat, revoke = false): Promise<boolean> {
  const name = c.name || c.id;
  const ui = netUI(c.network);
  if (ui.deleteChat) {
    const dc = ui.deleteChat as { title: string; body: string; ok: string; danger?: boolean };
    return confirmDialog({ title: dc.title, body: dc.body.replace(/\{name\}/g, name), ok: dc.ok, danger: dc.danger !== false });
  }
  const what =
    c.isGroup ? `Leave “${name}” and delete it from your chat list? You stop getting its messages; to come back someone has to add you again (or you rejoin by link).`
      : revoke ? `Delete the chat with ${name} for BOTH of you? All messages disappear for ${name} too. This can't be undone.`
      : `Delete the chat with ${name}? Its messages are removed for you (on your phone too); ${name} still has them.`;
  const ok = c.isGroup ? (ui.leaveGroup as string || 'Leave and delete') : revoke ? 'Delete for both' : 'Delete chat';
  const title = c.isGroup ? 'Leave the group?' : revoke ? 'Delete for both sides?' : 'Delete the chat?';
  return confirmDialog({ title, body: what, ok, danger: true });
}

/** Marks a chat unread again (this app's own counter; no network syncs it). */
function markUnread(c: Chat) {
  api(chatURL(c.id, '/unread'), {}).then(() => {
    setState(s => ({ chats: s.chats.map(x => (x.id === c.id && !x.unread ? { ...x, unread: 1 } : x)) }));
    toast('Marked as unread');
  }, errToast('Mark unread: '));
}

/** The chat-management items of a menu (header ⋯ and the chat-row menu). close() closes the menu. */
export function ChatActionItems({ chat, close }: { chat: Chat; close: () => void }) {
  const [muteOpen, setMuteOpen] = useState(false);
  const live = getState().chats.find(c => c.id === chat.id) || chat; // the list holds the newest state
  const spaces = <button key="spaces" type="button" className="it" role="menuitem"
    onClick={() => { close(); showSpaces({ chat: live }); }}>▤  Spaces…</button>;
  if (isBroadcast(live)) return spaces;
  const tip = (what: string) => (synced(live, what) ? undefined : (netUI(live.network).localOnlySettings as string) || 'Kept in this app only');
  const item = (label: string, fn: () => void, what: string, cls = '') => (
    <button key={label} type="button" className={'it ' + cls} role="menuitem" title={tip(what)} onClick={() => { close(); fn(); }}>
      {label}{!synced(live, what) && <span className="ca-local" aria-hidden="true"> · this app</span>}
    </button>
  );
  const muted = isMuted(live);
  const items: React.ReactNode[] = [];
  if (live.unread > 0) items.push(item('✓  Mark as read', () => chatAction(live, 'read'), 'read'));
  else items.push(item('●  Mark as unread', () => markUnread(live), 'unread')); // the app's own unread mark (web_chats.go)
  items.push(item(live.pinned ? '📌  Unpin' : '📌  Pin to top', () => chatAction(live, live.pinned ? 'unpin' : 'pin'), 'pin'));
  items.push(spaces);
  if (muted) items.push(item('🔔  Unmute', () => chatAction(live, 'unmute'), 'mute'));
  else {
    items.push(
      <button key="mute" type="button" className="it" role="menuitem" aria-expanded={muteOpen} title={tip('mute')} onClick={() => setMuteOpen(o => !o)}>
        🔕  Mute…{!synced(live, 'mute') && <span className="ca-local" aria-hidden="true"> · this app</span>}
      </button>);
    if (muteOpen) for (const [label, secs] of MUTE_FOR)
      items.push(<button key={label} type="button" className="it ca-sub" role="menuitem" onClick={() => { close(); chatAction(live, 'mute', { until: secs ? Math.floor(Date.now() / 1000) + secs : 0 }); }}>{label}</button>);
  }
  items.push(<button key="ask" type="button" className="it" role="menuitem" title="A fresh agent reads this chat and your tasks, picks the task and acts"
    onClick={() => { close(); askAboutChat(live); }}>🤖  Ask agent about this chat…</button>);
  items.push(item(live.archived ? '📤  Unarchive' : '🗄  Archive', () => chatAction(live, live.archived ? 'unarchive' : 'archive'), 'archive'));
  if (isSavedChat(live)) {
    items.push(<button key="del" type="button" className="it ca-danger" disabled title="Saved Messages can't be deleted from here">🗑  Delete chat</button>);
  } else {
    items.push(item('🗑  ' + deleteLabel(live), () => { confirmDelete(live).then(ok => { if (ok) chatAction(live, 'delete'); }); }, 'delete', 'ca-danger'));
    if (netUI(live.network).revoke && !live.isGroup)
      items.push(item('🗑  Delete for both sides', () => { confirmDelete(live, true).then(ok => { if (ok) chatAction(live, 'delete', { revoke: true }); }); }, 'delete', 'ca-danger'));
  }
  return <>{items}</>;
}

// ---------- the chat-row menu (right click, long press, Shift+F10 / context-menu key) ----------

const useRowMenu = create<{ chat: Chat | null; x: number; y: number }>(() => ({ chat: null, x: 0, y: 0 }));
export const openRowMenu = (chat: Chat, x: number, y: number) => useRowMenu.setState({ chat, x, y });
const closeRowMenu = () => useRowMenu.setState({ chat: null });

let pressTimer = 0, pressed = false;
/** Props for a chat row: right click and a long press (touch) open its menu; the click after a long press is swallowed. */
export function rowMenuProps(c: Chat) {
  return {
    onContextMenu: (e: React.MouseEvent) => { e.preventDefault(); openRowMenu(c, e.clientX, e.clientY); },
    onTouchStart: (e: React.TouchEvent) => {
      const t = e.touches[0], x = t.clientX, y = t.clientY;
      pressed = false;
      clearTimeout(pressTimer);
      pressTimer = window.setTimeout(() => { pressed = true; navigator.vibrate?.(10); openRowMenu(c, x, y); }, 500);
    },
    onTouchMove: () => clearTimeout(pressTimer),
    onTouchEnd: (e: React.TouchEvent) => { clearTimeout(pressTimer); if (pressed) { e.preventDefault(); pressed = false; } },
    onKeyDownCapture: (e: React.KeyboardEvent) => {
      if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
        e.preventDefault();
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        openRowMenu(c, r.left + 40, r.bottom - 4);
      }
    },
  };
}

/** Rendered once (ChatList); shows the row menu while one is open. */
export function ChatRowMenu() {
  const { chat, x, y } = useRowMenu();
  if (!chat) return null;
  return (
    <Menu key={chat.id + x + ',' + y} at={{ x, y }} onClose={closeRowMenu} className="ca-menu" label={'Actions for ' + (chat.name || chat.id)}>
      <div className="ca-title">{chat.name || chat.id}</div>
      <ChatActionItems chat={chat} close={closeRowMenu} />
    </Menu>
  );
}
