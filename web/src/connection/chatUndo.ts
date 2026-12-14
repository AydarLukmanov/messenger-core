import { chatURL } from '../core/api';
import { isEmailChat } from '../core/nets';
import { chatOverrides, closeMain, getState, loadChats, setState } from '../core/store';
import type { Chat } from '../core/types';
import { withUndo } from './undo';

// Archive, unarchive and delete-chat wait a few seconds behind an Undo toast before the network hears
// of them (ChatRowMenu.tsx's chatAction calls this). Meanwhile the chat list shows the result already;
// chatOverrides keeps a chat-list reload (any new message reloads it) from undoing that on screen.

export function delayChatAction(c: Chat, kind: 'archive' | 'unarchive' | 'delete', body: Record<string, unknown>, run: () => Promise<void>) {
  const name = c.name || c.id;
  const saved = getState().chats.find(x => x.id === c.id) ?? c;
  const p: Partial<Chat> | null = kind === 'delete' ? null : { archived: kind === 'archive' };
  chatOverrides.set(c.id, p);
  setState(s => ({ chats: p ? s.chats.map(x => (x.id === c.id ? { ...x, ...p } : x)) : s.chats.filter(x => x.id !== c.id) }));
  const open = getState().open;
  if (open?.chat.id === c.id) {
    if (p) setState({ open: { ...open, chat: { ...open.chat, ...p } } });
    else closeMain();
  }
  const label = kind === 'delete' ? (isEmailChat(getState().accounts, c) ? `Moved “${name}” to Trash` : `Deleted “${name}”`)
    : kind === 'archive' ? `Archived “${name}”` : `Moved “${name}” out of the archive`;
  withUndo(label,
    () => { chatOverrides.delete(c.id); void run(); },
    () => {
      chatOverrides.delete(c.id);
      setState(s => {
        const has = s.chats.some(x => x.id === c.id);
        const chats = has ? s.chats.map(x => (x.id === c.id ? { ...x, archived: saved.archived } : x))
          : [...s.chats, saved].sort((a, b) => b.lastTs - a.lastTs);
        const o = s.open?.chat.id === c.id ? { open: { ...s.open, chat: { ...s.open.chat, archived: saved.archived } } } : {};
        return { chats, ...o };
      });
      loadChats().catch(() => {});
    },
    () => {
      chatOverrides.delete(c.id);
      navigator.sendBeacon?.(chatURL(c.id, '/manage'), new Blob([JSON.stringify({ kind, ...body })], { type: 'application/json' }));
    });
}
