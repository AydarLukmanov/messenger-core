import { create } from 'zustand';
import { SESSION } from '../core/api';

// The page's live link to the server (Server-Sent Events from /api/events) and what the user sees
// about it (ConnBanner.tsx). EventSource retries on its own, but silently and forever, and a link that
// dies without an error (laptop sleep, a phone switching networks, a proxy dropping it) looks healthy.
// So the link is managed here: backoff with a visible countdown, a watchdog on the server's 25 s ping,
// a retry as soon as the browser is back online or the tab is shown again, and a "reconnected" signal
// that views use to fetch what they missed (onReconnect).

export type ConnState =
  | 'connecting' // first connection of this page
  | 'online'
  | 'down' // the server can't be reached; retrying at retryAt
  | 'offline'; // the browser has no network at all

interface Conn {
  state: ConnState;
  since: number; // ms: when the state began
  retryAt: number; // ms: next attempt while down (0 = trying now)
  tries: number; // failed attempts in a row
  back: number; // ms: when the link came back after an outage (the banner says "Back online" for a moment)
}

export const useConn = create<Conn>(() => ({ state: 'connecting', since: Date.now(), retryAt: 0, tries: 0, back: 0 }));
const setConn = (p: Partial<Conn>) => useConn.setState(s => (p.state && p.state !== s.state ? { ...p, since: Date.now() } : p));

/** The server link is up: sends go out now rather than into the outbox. */
export const isOnline = () => useConn.getState().state === 'online';

type Fn = () => void;
const reconnectFns = new Set<Fn>();
/** Runs fn every time the link comes back after an outage (not on the first connect); returns the unsubscribe. */
export function onReconnect(fn: Fn) {
  reconnectFns.add(fn);
  return () => { reconnectFns.delete(fn); };
}

interface Handlers { open: Fn; message: (data: string) => void }

const PING_GRACE = 65_000; // the server pings every 25 s (web.go); two missed pings = dead
const BACKOFF = [1000, 2000, 4000, 8000, 15000, 30000];

let es: EventSource | null = null, handlers: Handlers | null = null;
let retryTimer = 0, lastBeat = 0, pingSeen = false, everOpen = false, wasDown = false;

/** Starts the live link (once, from store.connectEvents). */
export function startConnection(h: Handlers) {
  if (handlers) return;
  handlers = h;
  if (navigator.onLine === false) setConn({ state: 'offline' });
  open();
  addEventListener('online', () => { if (!isOnline()) retryNow(); });
  addEventListener('offline', () => { drop(); setConn({ state: 'offline', retryAt: 0 }); });
  const wake = () => {
    if (document.visibilityState !== 'visible') return;
    if (!isOnline()) retryNow();
    else if (stale()) restart(); // asleep for a while: the link may be dead without having said so
  };
  document.addEventListener('visibilitychange', wake);
  addEventListener('pageshow', wake);
  addEventListener('focus', wake);
  setInterval(() => { if (isOnline() && stale()) restart(); }, 10_000);
}

const stale = () => pingSeen && Date.now() - lastBeat > PING_GRACE;

function open() {
  clearTimeout(retryTimer);
  drop();
  const src = es = new EventSource('/api/events');
  src.onopen = () => {
    if (src !== es) return;
    lastBeat = Date.now();
    const again = everOpen && wasDown;
    everOpen = true;
    wasDown = false;
    setConn({ state: 'online', tries: 0, retryAt: 0, back: again ? Date.now() : useConn.getState().back });
    handlers?.open();
    if (again) for (const fn of [...reconnectFns]) { try { fn(); } catch (e) { console.warn('reconnect:', e); } }
  };
  src.onmessage = e => { if (src === es) { lastBeat = Date.now(); handlers?.message(e.data); } };
  src.addEventListener('ping', () => { if (src === es) { lastBeat = Date.now(); pingSeen = true; } });
  src.onerror = () => { if (src === es) failed(); };
}

function drop() {
  if (es) { es.onopen = es.onmessage = es.onerror = null; es.close(); es = null; }
}

/** The link broke or could not open: retry with backoff (the browser's own retry is switched off by close()). */
function failed() {
  drop();
  wasDown = true;
  const { tries, state } = useConn.getState();
  if (navigator.onLine === false) { setConn({ state: 'offline', retryAt: 0 }); return; }
  const wait = BACKOFF[Math.min(tries, BACKOFF.length - 1)];
  setConn({ state: state === 'connecting' && !everOpen && tries === 0 ? 'connecting' : 'down', tries: tries + 1, retryAt: Date.now() + wait });
  clearTimeout(retryTimer);
  retryTimer = window.setTimeout(attempt, wait);
}

/** Before reopening, a plain request tells a signed-out session (401: to the login page) from a server that is down. */
async function attempt() {
  setConn({ retryAt: 0 });
  try {
    const r = await fetch('/api/status', { headers: { 'X-Session': SESSION }, cache: 'no-store' });
    if (r.status === 401) { location.replace('/login'); return; }
  } catch { failed(); return; }
  open();
}

function restart() { wasDown = true; open(); }

/** "Retry now" in the banner, and the browser saying the network is back. */
export function retryNow() {
  clearTimeout(retryTimer);
  wasDown = true;
  if (useConn.getState().state === 'offline' && navigator.onLine !== false) setConn({ state: 'down' });
  void attempt();
}
