import { useEffect, useRef, useState } from 'react';
import { api, chatURL } from '../core/api';
import { isEmailChat, netUI } from '../core/nets';
import { getState } from '../core/store';
import type { Chat } from '../core/types';
import { hue, initials } from '../core/util';

// @mention autocomplete in group chats: typing "@" lists the members (from the chat info endpoint,
// web_contacts.go). What a pick inserts depends on the network:
// - Telegram: "@username" (a real mention); members without a username go in as their name (plain text)
// - WhatsApp: "@<phone number>", which the server turns into a real mention (whatsapp_mentions.go)
// - Zalo: "@Name" as plain text

interface Member { name: string; detail?: string; me?: boolean; contactId?: string }
const cache = new Map<string, Promise<Member[]>>();
const loadMembers = (chatId: string) => {
  let p = cache.get(chatId);
  if (!p) {
    p = api<{ members?: Member[] }>(chatURL(chatId, '/info')).then(d => (d.members || []).filter(m => !m.me)).catch(() => { cache.delete(chatId); return []; });
    cache.set(chatId, p);
  }
  return p;
};

export const canMention = (chat: Chat) => chat.isGroup && !isEmailChat(getState().accounts, chat);

/** The text a pick inserts, and whether it is a real mention (notifies the person). */
function mentionText(chat: Chat, m: Member): [string, boolean] {
  const parts = (m.detail || '').split(' · '); // e.g. "@username · +phone"
  const user = parts.find(p => /^@\w{3,}$/.test(p)), phone = parts.find(p => /^\+\d{6,15}$/.test(p));
  const style = netUI(chat.network).mentionStyle as string | undefined;
  if (style === 'username' && user) return [user, true];
  if (style === 'phone' && phone) return ['@' + phone.slice(1), true];
  return [style === 'username' ? m.name : '@' + m.name, false];
}

interface Query { start: number; end: number; q: string }
// "@que|" right before the caret, at the start or after a space/newline/bracket
function queryAt(text: string, caret: number): Query | null {
  const before = text.slice(0, caret);
  const m = /(^|[\s(])@([\p{L}\p{N}_.+-]{0,32})$/u.exec(before);
  return m ? { start: caret - m[2].length - 1, end: caret, q: m[2] } : null;
}

export function useMentions(chat: Chat, input: React.RefObject<HTMLTextAreaElement | null>, text: string, setText: (s: string) => void) {
  const on = canMention(chat);
  const [query, setQuery] = useState<Query | null>(null);
  const [members, setMembers] = useState<Member[] | null>(null);
  const [sel, setSel] = useState(0);
  const dismissed = useRef<number>(-1); // Esc: don't reopen for the same "@"

  const update = () => {
    const t = input.current;
    if (!on || !t || t.selectionStart !== t.selectionEnd) return setQuery(null);
    const q = queryAt(t.value, t.selectionStart);
    if (q && q.start === dismissed.current) return setQuery(null);
    setQuery(q);
    if (q && !members) loadMembers(chat.id).then(setMembers);
  };
  useEffect(update, [text]);
  useEffect(() => { setMembers(null); setQuery(null); dismissed.current = -1; }, [chat.id]);

  const ql = (query?.q || '').toLowerCase();
  const list = query && members
    ? members.filter(m => !ql || m.name.toLowerCase().split(/\s+/).some(w => w.startsWith(ql)) || m.name.toLowerCase().startsWith(ql)
      || (m.detail || '').toLowerCase().replace(/^[@+]/, '').startsWith(ql)).slice(0, 8)
    : [];
  useEffect(() => setSel(0), [query?.q, members]);

  const pick = (m: Member) => {
    if (!query) return;
    const [ins] = mentionText(chat, m);
    const next = text.slice(0, query.start) + ins + ' ' + text.slice(query.end);
    setText(next);
    setQuery(null);
    const pos = query.start + ins.length + 1;
    requestAnimationFrame(() => { const t = input.current; if (t) { t.focus(); t.setSelectionRange(pos, pos); } });
  };
  /** Call first in the box's keydown; true when the list used the key. */
  const onKeyDown = (e: React.KeyboardEvent): boolean => {
    if (!query || !list.length) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setSel(s => (s + (e.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length); return true; }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pick(list[sel]); return true; }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); dismissed.current = query.start; setQuery(null); return true; }
    return false;
  };
  const popup = query && (members === null || list.length > 0) ? (
    <div className="mn-pop" role="listbox" aria-label="Mention a member">
      {members === null && <div className="mn-load">Loading members…</div>}
      {list.map((m, i) => {
        const [ins, real] = mentionText(chat, m);
        return (
          <div key={(m.contactId || '') + m.name + i} role="option" aria-selected={i === sel} className={'mn-item' + (i === sel ? ' on' : '')}
            title={real ? 'Inserts ' + ins : 'No username: inserted as plain text (no notification)'}
            onMouseDown={e => { e.preventDefault(); pick(m); }} onMouseEnter={() => setSel(i)}>
            <span className="mn-av" style={{ background: `hsl(${hue(m.name)} 45% 40%)` }}>{initials(m.name)}</span>
            <span className="mn-name">{m.name}</span>
            {m.detail && <span className="mn-detail">{m.detail}</span>}
          </div>
        );
      })}
    </div>
  ) : null;
  return { popup, onKeyDown, update };
}
