import { useEffect, useState } from 'react';
import { api } from '../core/api';
import { go } from '../core/router';
import { onEvent } from '../core/store';
import { showToast } from '../ui';

// How many agent-written messages wait for approval (Outgoing.tsx, outgoing.go): the badge in the left
// panel and the tab title. The server sends an "outgoing" event whenever the queue changes.
let count = 0;
const fns = new Set<(n: number) => void>();
const set = (n: number, announce = false) => {
  if (announce && n > count) {
    showToast(n - count === 1 ? 'An agent wants to send a message: approve it in Outgoing' : (n - count) + ' new messages to approve in Outgoing',
      { action: { label: 'Open', run: () => go('/outgoing') }, ms: 10000 });
  }
  count = n;
  for (const fn of fns) fn(n);
};
let started = false;
function start() {
  if (started) return;
  started = true;
  const load = () => api<{ pending: number }>('/api/outgoing/count').then(r => set(r.pending), () => {});
  load();
  onEvent(ev => { if ((ev as { type: string }).type === 'outgoing') set(((ev as { data?: { pending?: number } }).data?.pending) ?? 0, true); });
  setInterval(load, 60000); // in case an event was missed while the link was down
}

export function useOutgoingCount() {
  const [n, setN] = useState(count);
  useEffect(() => { start(); fns.add(setN); setN(count); return () => { fns.delete(setN); }; }, []);
  return n;
}
