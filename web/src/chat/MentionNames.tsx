import { useEffect } from 'react';
import { create } from 'zustand';
import { api, chatURL } from '../core/api';
import { hasCap } from '../core/nets';
import { useStore } from '../core/store';
import type { Chat } from '../core/types';
import type { Contact } from './NewChat';

// "@<number>" mentions in received WhatsApp text (a hidden LID or a phone number) shown as "@Name";
// a click opens that person's profile (chat info panel). Names come from GET /api/chats/{id}/mention-names
// (web/contacts.go → whatsapp/mentions.go), asked once per chat and number, a few at a time.

export const MENTION_RE = /(^|[^\w@])@(\d{6,20})\b/g;

/** chatId → number → the person, or null when the network doesn't know the number */
const useNames = create<Record<string, Record<string, Contact | null>>>(() => ({}));
const asked = new Set<string>();
const queue = new Map<string, Set<string>>();
let timer = 0;

function flush() {
  timer = 0;
  for (const [chatId, nums] of queue) {
    const list = [...nums];
    api<Record<string, Contact>>(chatURL(chatId, '/mention-names?n=' + list.join(',')))
      .then(r => useNames.setState(s => {
        const got = { ...s[chatId] };
        for (const n of list) got[n] = r[n] || null;
        return { [chatId]: got };
      }))
      .catch(() => list.forEach(n => asked.delete(chatId + ' ' + n)));
  }
  queue.clear();
}

function ask(chatId: string, nums: string[]) {
  for (const n of nums) {
    const k = chatId + ' ' + n;
    if (asked.has(k)) continue;
    asked.add(k);
    if (!queue.has(chatId)) queue.set(chatId, new Set());
    queue.get(chatId)!.add(n);
  }
  if (queue.size && !timer) timer = window.setTimeout(flush, 30);
}

/** The names of the number mentions in a WhatsApp chat's message text (asks the server for the ones not known yet). */
export function useMentionNames(chatId: string | undefined, text: string) {
  const acct = chatId ? chatId.slice(0, chatId.indexOf(':')) : '';
  const resolves = useStore(s => !!acct && s.accounts.some(a => a.id === acct && hasCap(a, 'mentionnames')));
  const nums = resolves && text.includes('@') ? [...text.matchAll(MENTION_RE)].map(m => m[2]) : [];
  const key = nums.join(',');
  useEffect(() => { if (chatId && key) ask(chatId, key.split(',')); }, [chatId, key]);
  return useNames(s => (chatId && key ? s[chatId] : undefined));
}

/** Opens a mentioned person's profile. */
export function showProfile(p: Contact) {
  if (!p.chatId) return;
  const chat: Chat = { id: p.chatId, network: p.network, account: p.account, name: p.name, isGroup: false, lastText: '', lastTs: 0, unread: 0 };
  import('./ChatInfo').then(m => m.showChatInfo(chat, p), () => {}); // the panel is mounted at start-up (core/lazy.tsx)
}

export function MentionLink({ p, raw }: { p: Contact; raw: string }) {
  if (!p.chatId) return <span className="mention" title={raw}>@{p.name}</span>;
  return (
    <a className="mention" href="#" title={p.detail ? p.name + ' · ' + p.detail : p.name}
      onClick={e => { e.preventDefault(); e.stopPropagation(); showProfile(p); }}>@{p.name}</a>
  );
}
