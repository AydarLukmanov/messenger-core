import { api, chatURL } from '../core/api';
import { isOnline, useConn } from './connection';
import { getState, toast } from '../core/store';
import type { Message } from '../core/types';

// Text messages typed while the server can't be reached wait here (localStorage, so they survive a
// reload) and go out in order once the link is back. A send that fails for good (the server or the
// network refused it) while its chat isn't open is put back into that chat's draft, never dropped.

export interface OutItem {
  id: string; // the 🕓 copy's ID in the chat view ("pending-…")
  chatId: string;
  topic: number;
  text: string;
  replyToId?: string;
  replySender?: string;
  replyText?: string;
  ts: number; // unix seconds, when it was written
  tried?: boolean; // a send was attempted whose outcome is unknown (the link broke mid-request)
}

const KEY = 'outbox';
function load(): OutItem[] {
  try { const l = JSON.parse(localStorage.getItem(KEY) || '[]'); return Array.isArray(l) ? l : []; } catch { return []; }
}
function save(l: OutItem[]) {
  try { if (l.length) localStorage.setItem(KEY, JSON.stringify(l)); else localStorage.removeItem(KEY); } catch { /* private mode */ }
  for (const fn of countFns) fn(l.length);
}

/** Messages waiting for the connection. */
export const outboxCount = () => load().length;
const countFns = new Set<(n: number) => void>();
/** Calls fn with the number of waiting messages whenever it changes (this tab or another). */
export function onOutboxCount(fn: (n: number) => void) {
  countFns.add(fn);
  return () => { countFns.delete(fn); };
}
addEventListener('storage', e => { if (e.key === KEY) for (const fn of countFns) fn(load().length); });

export const isQueued = (id: string) => load().some(i => i.id === id);
/** The waiting messages of one chat (or forum topic), as 🕓 messages for its view. */
export function queuedFor(chatId: string, topic: number): Message[] {
  return load().filter(i => i.chatId === chatId && (i.topic || 0) === (topic || 0)).map(toMessage);
}
export const toMessage = (i: OutItem): Message => ({
  chatId: i.chatId, id: i.id, sender: '', fromMe: true, text: i.text, ts: i.ts, status: -1, topic: i.topic || undefined,
  replyToId: i.replyToId, replySender: i.replySender, replyText: i.replyText,
});

/** Puts a 🕓 message into the outbox (it is sent when the link is back). */
export function enqueue(m: Message, tried = false) {
  const l = load();
  if (l.some(i => i.id === m.id)) return;
  l.push({ id: m.id, chatId: m.chatId, topic: m.topic || 0, text: m.text, replyToId: m.replyToId, replySender: m.replySender, replyText: m.replyText, ts: m.ts, tried });
  save(l);
}
/** Takes a message out (the user deleted the 🕓 copy). */
export function unqueue(id: string) {
  const l = load(), rest = l.filter(i => i.id !== id);
  if (rest.length !== l.length) save(rest);
}

// ---------- what happened to a queued message, for the chat view showing it ----------

export type OutEvent = { type: 'sent'; item: OutItem; msg: Message } | { type: 'failed'; item: OutItem; error: string };
type Listener = (ev: OutEvent) => boolean; // true: the view took care of it
const listeners = new Set<Listener>();
export function onOutbox(fn: Listener) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
function tell(ev: OutEvent) {
  let taken = false;
  for (const fn of listeners) if (fn(ev)) taken = true;
  return taken;
}

// ---------- drafts (the same keys as Composer.tsx) ----------

const draftKey = (chatId: string, topic: number) => 'draft:' + chatId + (topic > 0 ? ':' + topic : '');
/** Adds text to the chat's draft (below what is already there), so an unsent message is never lost. */
export function keepAsDraft(chatId: string, topic: number, text: string) {
  const k = draftKey(chatId, topic);
  try {
    const cur = localStorage.getItem(k) || '';
    if (cur.includes(text.trim())) return;
    localStorage.setItem(k, cur.trim() ? cur.replace(/\s+$/, '') + '\n' + text : text);
  } catch { /* private mode */ }
}
const chatName = (id: string) => getState().chats.find(c => c.id === id)?.name || 'the chat';

// ---------- sending ----------

/** A fetch that never reached the server (TypeError), as opposed to an error the server answered with. */
export const isNetworkError = (e: unknown) => e instanceof TypeError;

let flushing = false;
/** Sends what is waiting, oldest first; stops at the first network error. One tab at a time (Web Locks). */
export async function flush() {
  if (flushing || !isOnline() || !load().length) return;
  flushing = true;
  try {
    const locks = (navigator as Navigator & { locks?: LockManager }).locks;
    if (locks) await locks.request('messenger-outbox', { ifAvailable: true }, async lock => { if (lock) await sendAll(); });
    else await sendAll();
  } finally { flushing = false; }
}

async function sendAll() {
  for (;;) {
    const item = load()[0];
    if (!item || !isOnline()) return;
    if (item.tried && await alreadySent(item)) { unqueue(item.id); tell({ type: 'sent', item, msg: toMessage(item) }); continue; }
    markTried(item.id);
    try {
      const msg = await api<Message>(chatURL(item.chatId, '/send'), { text: item.text, topic: item.topic, replyTo: item.replyToId || undefined });
      unqueue(item.id);
      tell({ type: 'sent', item, msg });
    } catch (e) {
      if (isNetworkError(e)) return; // still unreachable: the next reconnect tries again
      unqueue(item.id);
      const error = (e as Error).message;
      if (!tell({ type: 'failed', item, error })) {
        keepAsDraft(item.chatId, item.topic, item.text);
        toast(`Couldn't send to ${chatName(item.chatId)}: ${error}. The text is back in its draft.`);
      }
    }
  }
}

function markTried(id: string) {
  const l = load(), it = l.find(i => i.id === id);
  if (it && !it.tried) { it.tried = true; save(l); }
}

/** A send whose answer was lost may still have gone out: look for it among the chat's newest messages. */
async function alreadySent(item: OutItem) {
  try {
    const qs = item.topic ? '?topic=' + item.topic : '';
    const list = await api<Message[]>(chatURL(item.chatId, '/messages' + qs));
    const text = item.text.trim();
    return list.some(m => m.fromMe && m.ts >= item.ts - 60 && (m.text || '').trim() === text);
  } catch { return false; }
}

/** Sends queued messages whenever the link is up (also what was left from before a reload). */
export function startOutbox() {
  useConn.subscribe((s, prev) => { if (s.state === 'online' && prev.state !== 'online') setTimeout(() => void flush(), 300); });
  if (isOnline()) void flush();
  setInterval(() => { if (load().length) void flush(); }, 15_000); // a send that failed while the link looked up
}
