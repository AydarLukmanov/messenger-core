// Interaction capture: what the user does in the app goes to the server's append-only interaction log
// (interactions.go), beside the messages in and out. The server records commands (send, edit, react…)
// itself; this records what only the browser knows: where you went (every view has a URL, router.ts),
// how long you stayed, leaving/returning to the app, searches.
import { SESSION } from './api';
import { pluginView } from './plugins';
import { getState, useStore } from './store';

export interface TrackFields { chatId?: string; msgId?: string; topic?: number; ms?: number; data?: Record<string, unknown> }
interface Ev extends TrackFields { kind: string; ts: number }

const queue: Ev[] = [];
let timer = 0;

export function track(kind: string, f: TrackFields = {}) {
  queue.push({ kind, ts: Date.now(), ...f });
  if (!timer) timer = window.setTimeout(() => flush(), 1500);
}

function flush(leaving = false) {
  clearTimeout(timer);
  timer = 0;
  if (!queue.length) return;
  const body = JSON.stringify({ session: SESSION, events: queue.splice(0) });
  if (leaving && navigator.sendBeacon) {
    navigator.sendBeacon('/api/interactions', new Blob([body], { type: 'application/json' }));
    return;
  }
  fetch('/api/interactions', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Session': SESSION }, body, keepalive: true }).catch(() => {});
}

type S = ReturnType<typeof getState>;

/** A short name of the place the state shows, for the log. */
export function titleOf(s: S): string {
  switch (s.mode) {
    case 'stream': return 'Stream';
    case 'activity': return 'Activity';
    case 'projects': return 'Projects';
    case 'meds': return 'Meds';
    case 'usage': return 'Subscriptions';
    case 'dictations': return 'Dictations';
    case 'outgoing': return 'Outgoing';
    case 'agents': return s.agent ? 'Agent ' + s.agent : 'Agents';
  }
  const pv = pluginView(s.mode);
  if (pv) {
    const sub = pv.subPath ? s.subpaths[pv.id] : '';
    return pv.label + (sub ? ' · ' + sub : '');
  }
  if (!s.open) return 'Chats';
  const t = s.open.topic > 0 ? ' · ' + (s.open.topicTitle && s.open.topicTitle !== 'Topic' ? s.open.topicTitle : '#' + s.open.topic) : '';
  return (s.open.chat.name || s.open.chat.id) + t;
}

/** Record every change of place (path), with the time spent (visible) at the previous one. */
export function startTracking(pathOf: (s: S) => string) {
  let path = '', since = Date.now(), shown = 0; // shown: visible ms at the current place before the last hide
  const visit = (s: S) => {
    const next = pathOf(s);
    if (next === path) return;
    const prev = path, prevMs = shown + (document.hidden ? 0 : Date.now() - since);
    path = next; since = Date.now(); shown = 0;
    const o = s.mode === 'chats' ? s.open : null;
    track('nav.' + s.mode, {
      chatId: o?.chat.id, topic: o && o.topic > 0 ? o.topic : undefined,
      data: { path: next, title: titleOf(s), ...(prev ? { prev, prevMs } : {}) },
    });
  };
  visit(getState());
  useStore.subscribe(visit);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      shown += Date.now() - since;
      track('app.hide', { data: { path, ms: shown } });
      flush(true);
    } else {
      since = Date.now();
      track('app.show', { data: { path } });
    }
  });
  addEventListener('pagehide', () => flush(true));

  let searchTimer = 0, lastSearch = '';
  useStore.subscribe(s => {
    if (s.search === lastSearch) return;
    lastSearch = s.search;
    clearTimeout(searchTimer);
    const q = s.search.trim();
    if (q.length >= 2) searchTimer = window.setTimeout(() => track('search', { data: { q, mode: s.mode, path } }), 1500);
  });
}
