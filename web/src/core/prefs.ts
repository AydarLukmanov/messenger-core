// User preferences (the Settings dialog, Settings.tsx), kept in localStorage under "prefs" as one JSON object.
// Any module can read them: getPrefs() now, usePrefs() in a component, onPrefs(fn) to follow changes.
// The look-related ones are applied to <html> right away (classes and CSS variables, see css/settings.css).
import { useSyncExternalStore } from 'react';
import { getState, useStore } from './store';
import { pluginView } from './plugins';
import { isPhone, isTouch } from './util';

export type SendKey = 'enter' | 'mod'; // enter: Enter sends, Shift+Enter new line; mod: Ctrl/Cmd+Enter sends, Enter new line
export type TextSize = 'small' | 'normal' | 'large' | 'xlarge';
export type AppSize = 'auto' | 's' | 'm' | 'l' | 'xl' | 'xxl';
export type StartView = string;

export interface Prefs {
  sendKey: SendKey;
  appSize: AppSize; // all text in the app (CSS --fs); auto = larger on a tablet
  textSize: TextSize; // messages and the composer, on top of appSize
  compact: boolean; // tighter chat list and message bubbles
  accountTags: boolean; // the account tag next to a chat's name (when a messenger has several accounts)
  hideMessageSidebar: boolean;
  hideWorkspaceSidebar: boolean;
  recentFirst: boolean; // 🕘 in the top bar: Projects as one task list newest first (project name on each row), chats by recency only (no pinned on top)
  startView: StartView; // what opening the app at "/" shows
  tipsSeen: number; // the "What's new" card version dismissed (help.ts WHATS_NEW), 0 = never
  hintsOff: string; // one-time hints dismissed (help.ts HINTS), space-separated ids
  // notifications (on, sound, preview) are notify.ts's own settings
}

export const DEFAULTS: Prefs = {
  sendKey: 'enter', appSize: 'auto', textSize: 'normal', compact: false, accountTags: true, startView: 'chats', tipsSeen: 0, hintsOff: '',
  hideMessageSidebar: false, hideWorkspaceSidebar: false, recentFirst: false,
};

export const TEXT_PX: Record<TextSize, number> = { small: 13, normal: 14, large: 16, xlarge: 18 };
export const APP_SCALE: Record<Exclude<AppSize, 'auto'>, number> = { s: 0.92, m: 1, l: 1.12, xl: 1.25, xxl: 1.4 };
/** The app text scale in effect: auto is 1.15 on a tablet (touch, wider than a phone; an iPad), 1 elsewhere. */
export const appScale = (p: Prefs) => p.appSize === 'auto' ? (isTouch.matches && !isPhone.matches ? 1.15 : 1) : APP_SCALE[p.appSize];

const KEY = 'prefs';
function load(): Prefs {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '{}');
    const p = { ...DEFAULTS };
    if (v && typeof v === 'object') for (const k of Object.keys(DEFAULTS) as (keyof Prefs)[]) {
      if (typeof v[k] === typeof DEFAULTS[k]) (p as Record<string, unknown>)[k] = v[k];
    }
    if (!(p.textSize in TEXT_PX)) p.textSize = 'normal';
    if (p.appSize !== 'auto' && !(p.appSize in APP_SCALE)) p.appSize = 'auto';
    return p;
  } catch { return { ...DEFAULTS }; }
}

let cur = load();
const subs = new Set<(p: Prefs) => void>();

export const getPrefs = (): Prefs => cur;

/** Changes some preferences, saves them and applies them at once. */
export function setPrefs(patch: Partial<Prefs>) {
  cur = { ...cur, ...patch };
  try { localStorage.setItem(KEY, JSON.stringify(cur)); } catch { /* private mode */ }
  changed();
}
export const setPref = <K extends keyof Prefs>(k: K, v: Prefs[K]) => setPrefs({ [k]: v } as Partial<Prefs>);
export const resetPrefs = () => { try { localStorage.removeItem(KEY); } catch { /* */ } cur = { ...DEFAULTS }; changed(); };

/** Calls fn after every change (also one made in another tab); returns the unsubscribe. */
export function onPrefs(fn: (p: Prefs) => void) {
  subs.add(fn);
  return () => { subs.delete(fn); };
}

export function usePrefs(): Prefs {
  return useSyncExternalStore(onPrefs, getPrefs);
}

function changed() {
  apply(cur);
  for (const fn of subs) fn(cur);
}

function apply(p: Prefs) {
  const root = document.documentElement;
  const fs = appScale(p);
  root.style.setProperty('--fs', String(fs)); // every px font size in the CSS is multiplied by it (vite.config.ts)
  root.style.setProperty('--msg-fs', Math.round(TEXT_PX[p.textSize] * fs * 2) / 2 + 'px');
  root.classList.toggle('compact', p.compact);
  root.classList.toggle('no-acct-tags', !p.accountTags);
}
apply(cur);
for (const q of [isTouch, isPhone]) q.addEventListener('change', () => { if (cur.appSize === 'auto') apply(cur); }); // split view, rotation
addEventListener('storage', e => { if (e.key === KEY || e.key === null) { cur = load(); changed(); } });

/** Whether this key press in the composer sends the message (on a computer; on a phone the Send button sends). */
export function isSendKey(e: { key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey?: boolean; nativeEvent?: { isComposing?: boolean }; isComposing?: boolean }) {
  if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.nativeEvent?.isComposing || e.isComposing || isTouch.matches) return false;
  const mod = e.ctrlKey || e.metaKey;
  return cur.sendKey === 'mod' ? mod : true; // with "Enter sends", Ctrl/Cmd+Enter sends too
}

export const MOD_KEY = navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl+';

/** The composer's tooltip text for sending. */
export function sendHint() {
  return cur.sendKey === 'mod' ? MOD_KEY + 'Enter sends · Enter: new line' : 'Enter sends · Shift+Enter: new line';
}

// ---------- the view shown when the app opens at "/" ----------
const LAST = 'prefs.lastPath';
const START_PATH: Record<string, string> = {
  stream: '/stream', activity: '/activity', projects: '/projects', agents: '/agents', meds: '/meds', usage: '/usage', dictations: '/dictations', outgoing: '/outgoing',
};

/** Call before the router starts: opening the bare "/" goes to the chosen start view; also keeps the last place for "last". */
export function applyStartView() {
  if (location.pathname === '/' && !location.search) {
    const v = cur.startView;
    let to = '';
    if (v === 'last') { try { to = localStorage.getItem(LAST) || ''; } catch { /* */ } }
    else if (v !== 'chats') to = START_PATH[v] || pluginView(v)?.path || '';
    if (to && to !== '/' && to.startsWith('/')) history.replaceState(history.state, '', to);
  }
  let t = 0;
  useStore.subscribe(() => {
    clearTimeout(t);
    // after the router has written the URL for this state
    t = window.setTimeout(() => {
      const p = location.pathname + location.search;
      if (p.startsWith('/login') || getState().dialog) return;
      try { localStorage.setItem(LAST, p); } catch { /* */ }
    }, 300);
  });
}
