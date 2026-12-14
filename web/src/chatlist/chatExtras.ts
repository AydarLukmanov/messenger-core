import { create } from 'zustand';
import { api } from '../core/api';
import { onEvent, useStore } from '../core/store';
import type { Chat } from '../core/types';

// Chat-list extras: who is online / typing (Telegram pushes it; presence.go), unread mentions
// (GET /api/mentions) and saved drafts (Composer keeps them in localStorage as "draft:<chat>[:<topic>]").

export interface Online { chatId: string; online: boolean; until?: number; lastSeen?: number }
export interface Typing { chatId: string; who?: string; action: string; until: number }

interface Extras {
  online: Record<string, Online>;
  typing: Record<string, Typing>;
  mentions: Record<string, number>;
  drafts: Record<string, string>;
}

export const useExtras = create<Extras>(() => ({ online: {}, typing: {}, mentions: {}, drafts: {} }));
const set = useExtras.setState;

const timers: Record<string, number> = {};
function putTyping(t: Typing) {
  clearTimeout(timers[t.chatId]);
  const left = t.action ? t.until - Date.now() : 0;
  set(s => {
    const typing = { ...s.typing };
    if (left > 0) typing[t.chatId] = t; else delete typing[t.chatId];
    return { typing };
  });
  if (left > 0) timers[t.chatId] = window.setTimeout(() => putTyping({ ...t, action: '' }), left);
}
const putOnline = (o: Online) => set(s => ({ online: { ...s.online, [o.chatId]: o } }));

/** Online now: Telegram's "online" lapses at until unless renewed. */
export const isOnline = (o: Online | undefined) => !!o && o.online && (!o.until || o.until * 1000 > Date.now());

const DRAFT = 'draft:';
/** The saved draft of every chat (a forum's topics: the newest found), from localStorage. */
export function readDrafts(chats: Chat[]): Record<string, string> {
  const keys = new Map<string, string>();
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith(DRAFT)) keys.set(k, localStorage.getItem(k) || '');
    }
  } catch { return {}; }
  const out: Record<string, string> = {};
  if (!keys.size) return out;
  for (const c of chats) {
    let d = keys.get(DRAFT + c.id);
    if (!d && c.isForum) for (const [k, v] of keys) if (k.startsWith(DRAFT + c.id + ':') && /^\d+$/.test(k.slice(DRAFT.length + c.id.length + 1))) { d = v; break; }
    if (d && d.trim()) out[c.id] = d.trim().replace(/\s+/g, ' ');
  }
  return out;
}
export const refreshDrafts = () => set({ drafts: readDrafts(useStore.getState().chats) });

let mentionsTimer = 0;
function loadMentions() {
  clearTimeout(mentionsTimer);
  mentionsTimer = window.setTimeout(() => {
    api<Record<string, number>>('/api/mentions').then(m => set({ mentions: m || {} })).catch(() => {});
  }, 800);
}

let started = false;
/** Starts listening (once): presence events, mentions on chat changes, drafts on storage changes. */
export function startExtras() {
  if (started) return;
  started = true;
  api<{ online: Online[]; typing: Typing[] }>('/api/presence').then(p => {
    set({ online: Object.fromEntries((p.online || []).map(o => [o.chatId, o])) });
    (p.typing || []).forEach(putTyping);
  }).catch(() => {});
  loadMentions();
  onEvent(ev => {
    const e = ev as unknown as { type: string; data: { online?: Online; typing?: Typing; chatId?: string } };
    if (e.type === 'presence') {
      if (e.data.online) putOnline(e.data.online);
      if (e.data.typing) putTyping(e.data.typing);
    } else if (e.type === 'message') {
      // a message from someone ends their typing
      const id = e.data.chatId;
      if (id && useExtras.getState().typing[id]) putTyping({ chatId: id, action: '', until: 0 });
      loadMentions();
    } else if (e.type === 'chats') loadMentions();
  });
  addEventListener('storage', e => { if (!e.key || e.key.startsWith(DRAFT)) refreshDrafts(); });
}
