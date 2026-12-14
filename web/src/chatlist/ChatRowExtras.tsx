import { isEmailChat } from '../core/nets';
import { pluginChatRowPreviewPrefix } from '../core/plugins';
import { useStore } from '../core/store';
import { isOnline, useExtras } from './chatExtras';
import type { Chat } from '../core/types';
import { emailPreview } from '../email/EmailView';
import './chatlist.css';

// Bits of a chat-list row (ChatList.tsx) fed by chatExtras.ts: the preview line (typing… / Draft: / last
// message), the @ marker for unread mentions and the green "online" dot.

/** The preview line: someone typing wins, then your unsent draft (not for the open chat), then the last message. */
export function LastLine({ c, on }: { c: Chat; on: boolean }) {
  const accounts = useStore(s => s.accounts);
  const typing = useExtras(s => s.typing[c.id]);
  const draft = useExtras(s => (on ? '' : s.drafts[c.id] || ''));
  if (typing) {
    const t = (typing.who ? typing.who + ' is ' : '') + typing.action + '…';
    return <span className="last cl-typing" title={t}>{t}</span>;
  }
  if (draft) return <span className="last" title={'Draft: ' + draft}><span className="cl-draft">Draft:</span> {draft}</span>;
  const prefix = pluginChatRowPreviewPrefix(c);
  return <span className="last">{prefix}{isEmailChat(accounts, c) ? emailPreview(c.lastText) : c.lastText}</span>;
}

/** "@" before the unread badge when unread messages mention you or reply to you (group chats). */
export function MentionMark({ c }: { c: Chat }) {
  const n = useExtras(s => s.mentions[c.id] || 0);
  if (!n || c.unread <= 0) return null;
  return <span className="cl-at" title={n === 1 ? 'You were mentioned or replied to' : `You were mentioned or replied to ${n} times`} aria-label={n + ' unread mentions'}>@</span>;
}

/** Green dot on the avatar of a private chat whose person is online (Telegram tells; other networks don't). */
export function OnlineDot({ c }: { c: Chat }) {
  const o = useExtras(s => s.online[c.id]);
  if (c.isGroup || !o) return null;
  return isOnline(o) ? <span className="cl-online" title="Online" aria-label="online" /> : null;
}
