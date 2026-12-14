import { useEffect, useRef } from 'react';
import { api } from '../core/api';
import { onReconnect } from './connection';
import { enqueue, isNetworkError, keepAsDraft, onOutbox, queuedFor, unqueue } from './outbox';
import { getState, toast } from '../core/store';
import type { Chat, Message } from '../core/types';

// The chat view's side of connection resilience (ChatView.tsx calls these): queued 🕓 messages,
// catching up after a reconnect, and unsent messages kept as a draft when the chat is left.

const PENDING = 'pending-', SENDING = -1, FAILED = -2; // the same local states as ChatView.tsx
const isLocal = (m: Message) => m.id.startsWith(PENDING);

type SetMsgs = React.Dispatch<React.SetStateAction<Message[] | null>>;

// chat views on screen, by chat + topic, so a send that fails after its view is gone ends up in the draft
const mounted = new Map<string, number>();
const viewKey = (chatId: string, topic: number) => chatId + '#' + (topic || 0);

/** The first page of a chat plus its messages still waiting in the outbox (not when opened at an older message). */
export function withQueued(list: Message[], chatId: string, topic: number, jumped: boolean): Message[] {
  if (jumped) return list;
  const q = queuedFor(chatId, topic).filter(m => !list.some(x => x.id === m.id));
  return q.length ? [...list, ...q] : list;
}

/**
 * A text send failed (ChatView's deliver). Returns true when handled here: the server was unreachable,
 * so the message waits in the outbox (still 🕓), or the chat view is gone, so the text goes into the draft.
 */
export function deliveryFailed(tmp: Message, e: unknown): boolean {
  if (isNetworkError(e)) {
    enqueue(tmp, true);
    toast('No connection to the server: the message will be sent when it is back');
    return true;
  }
  if (!mounted.get(viewKey(tmp.chatId, tmp.topic || 0))) {
    keepAsDraft(tmp.chatId, tmp.topic || 0, tmp.text);
    toast(`Couldn't send to ${getState().chats.find(c => c.id === tmp.chatId)?.name || 'the chat'}: ${(e as Error).message}. The text is back in its draft.`);
    return true;
  }
  return false;
}

/** Keeps the view in step with the outbox and the connection. latest: the URL of the newest page of messages. */
export function useConnSync(chat: Chat, topic: number, jumped: boolean, msgs: Message[] | null, setMsgs: SetMsgs, latest: () => string) {
  const cur = useRef(msgs);
  cur.current = msgs;
  useEffect(() => {
    const k = viewKey(chat.id, topic);
    mounted.set(k, (mounted.get(k) || 0) + 1);
    const offOutbox = onOutbox(ev => {
      const { item } = ev;
      if (item.chatId !== chat.id || (item.topic || 0) !== (topic || 0)) return false;
      if (ev.type === 'sent') {
        setMsgs(l => {
          if (!l) return l;
          const rest = l.filter(x => x.id !== item.id);
          return ev.msg.id === item.id || rest.some(x => x.id === ev.msg.id) ? rest : [...rest, ev.msg];
        });
      } else {
        setMsgs(l => l && l.map(x => (x.id === item.id ? { ...x, status: FAILED } : x)));
        toast('Send failed: ' + ev.error);
      }
      return true;
    });
    // back after an outage: fetch the newest page and add what arrived meanwhile
    const offReconnect = onReconnect(() => {
      if (jumped) return; // showing an older stretch: the ↓ button reloads the end
      api<Message[]>(latest()).then(list => {
        setMsgs(l => {
          if (!l) return l;
          const seen = new Set(l.map(x => x.id));
          const fresh = list.filter(x => !seen.has(x.id) && !(x.fromMe && l.some(p => isLocal(p) && p.status === SENDING && p.text.trim() === (x.text || '').trim())));
          if (!fresh.length) return l;
          const local = l.filter(isLocal), rest = l.filter(x => !isLocal(x));
          return [...rest, ...fresh].sort((a, b) => a.ts - b.ts).concat(local);
        });
      }, () => {});
    });
    return () => {
      offOutbox();
      offReconnect();
      const n = (mounted.get(k) || 1) - 1;
      if (n) mounted.set(k, n); else mounted.delete(k);
      // leaving the chat: "Not sent" messages go back into the draft instead of vanishing
      const failed = (cur.current || []).filter(m => isLocal(m) && m.status === FAILED);
      if (failed.length) {
        for (const m of failed) keepAsDraft(chat.id, topic, m.text);
        toast(failed.length === 1 ? 'The unsent message was kept as a draft' : failed.length + ' unsent messages were kept as a draft');
      }
    };
  }, []);
}

/** The 🕓 copy was deleted by the user: it must not be sent later. */
export const discardQueued = (m: Message) => unqueue(m.id);
