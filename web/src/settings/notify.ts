// Notifications for new incoming messages, the optional sound, the unread badge on the favicon / app icon,
// and the PWA bits that need script (service worker registration, the "Install app" prompt).
// Opt-in only: nothing asks for permission until the user turns notifications on (NotifySettings.tsx).
import { useSyncExternalStore } from 'react';
import { go } from '../core/router';
import { getState, loadChats, onEvent, toast, useStore } from '../core/store';
import type { Chat, Message } from '../core/types';

// ---------- settings (localStorage) ----------
const K = { on: 'notify', sound: 'notify.sound', preview: 'notify.preview' };
const read = (k: string, dflt: boolean) => { try { const v = localStorage.getItem(k); return v === null ? dflt : v === '1'; } catch { return dflt; } };
const store = (k: string, v: boolean) => { try { localStorage.setItem(k, v ? '1' : '0'); } catch { /* private mode */ } };

export interface NotifyState {
  on: boolean; // the user turned notifications on (and the browser allows them)
  sound: boolean;
  preview: boolean; // show the message text (off: only "New message")
  perm: NotificationPermission | 'unsupported';
  why: string; // why notifications can't work here ('' = they can)
  install: boolean; // the browser offered to install the app (Chrome / Edge / Android)
  standalone: boolean; // running as the installed app
}

const supported = typeof window !== 'undefined' && 'Notification' in window;
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standaloneMQ = matchMedia('(display-mode: standalone)');
const isStandalone = () => standaloneMQ.matches || (navigator as { standalone?: boolean }).standalone === true;

function whyNot(): string {
  if (!isSecureContext) return 'Notifications need https (or localhost). Open the app through its https address.';
  if (!supported) return isIOS && !isStandalone()
    ? 'On iPhone/iPad, add the app to the Home Screen first (Share → Add to Home Screen), then open it from there.'
    : "This browser can't show notifications.";
  return '';
}

let state: NotifyState = {
  on: false, sound: read(K.sound, false), preview: read(K.preview, true),
  perm: supported ? Notification.permission : 'unsupported', why: whyNot(), install: false, standalone: isStandalone(),
};
state.on = read(K.on, false) && state.perm === 'granted' && !state.why;
const subs = new Set<() => void>();
function update(p: Partial<NotifyState>) { state = { ...state, ...p }; for (const f of subs) f(); }
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

/** The notification settings, live (for the settings UI). */
export const useNotify = () => useSyncExternalStore(subscribe, () => state);

/** Turn notifications on (asks the browser for permission; call it from a click) or off. */
export async function setNotify(on: boolean) {
  if (!on) { store(K.on, false); update({ on: false }); return; }
  if (state.why) { toast(state.why); return; }
  let perm = Notification.permission;
  if (perm === 'default') {
    try { perm = await Notification.requestPermission(); } catch { perm = Notification.permission; }
  }
  update({ perm });
  if (perm !== 'granted') {
    toast(perm === 'denied'
      ? 'Notifications are blocked for this site. Allow them in the browser\'s site settings (the icon left of the address), then try again.'
      : 'Notifications were not allowed.');
    return;
  }
  store(K.on, true);
  update({ on: true });
  unlockAudio();
  show({ title: 'Notifications are on', body: 'New messages will show up here while Messenger is open.', tag: 'notify-test', url: '' });
}
export function setSound(on: boolean) {
  store(K.sound, on); update({ sound: on });
  if (on) { unlockAudio(); ding(); }
}
export function setPreview(on: boolean) { store(K.preview, on); update({ preview: on }); }

// ---------- sound (Web Audio, no file) ----------
let audio: AudioContext | null = null;
function unlockAudio() {
  try {
    audio ??= new AudioContext();
    if (audio.state === 'suspended') void audio.resume();
  } catch { /* no Web Audio */ }
}
let lastDing = 0;
function ding() {
  const now = Date.now();
  if (!audio || audio.state !== 'running' || now - lastDing < 1500) return;
  lastDing = now;
  const t = audio.currentTime;
  for (const [i, f] of [880, 1320].entries()) {
    const o = audio.createOscillator(), g = audio.createGain();
    o.type = 'sine';
    o.frequency.value = f;
    const s = t + i * 0.12;
    g.gain.setValueAtTime(0, s);
    g.gain.linearRampToValueAtTime(0.18, s + 0.01);
    g.gain.exponentialRampToValueAtTime(0.001, s + 0.25);
    o.connect(g).connect(audio.destination);
    o.start(s);
    o.stop(s + 0.3);
  }
}

// ---------- showing a notification ----------
let swReg: ServiceWorkerRegistration | null = null;

function show(n: { title: string; body: string; tag: string; url: string }) {
  const opts: NotificationOptions & { renotify?: boolean } = {
    body: n.body, tag: n.tag, icon: '/icon-192.png', badge: '/icon-192.png', data: { url: n.url },
  };
  if (n.tag) opts.renotify = true; // a new message in the same chat replaces the old notification and alerts again
  // phones (Android Chrome, iOS home-screen app) only allow notifications through the service worker
  if (swReg) { swReg.showNotification(n.title, opts).catch(() => plain(n, opts)); return; }
  plain(n, opts);
}
function plain(n: { title: string; url: string }, opts: NotificationOptions) {
  try {
    const note = new Notification(n.title, opts);
    note.onclick = () => { window.focus(); if (n.url) go(n.url); note.close(); };
  } catch { /* e.g. Android without a service worker */ }
}

/** A chat muted on its network (when the server reports it; the field may not exist yet). */
export function isMuted(c: Chat): boolean {
  const x = c as Chat & { muted?: boolean; mutedUntil?: number; muteUntil?: number };
  const until = x.mutedUntil ?? x.muteUntil ?? 0;
  return !!x.muted || until < 0 || until > Date.now() / 1000; // -1 = muted forever (store_chatprefs.go)
}

const MEDIA: Record<string, string> = { photo: '📷 Photo', video: '🎬 Video', audio: '🎵 Audio', voice: '🎤 Voice message', sticker: 'Sticker', document: '📎 File' };
export function bodyOf(m: Message, chat: Chat | undefined, preview: boolean): string {
  if (!preview) return 'New message';
  let text = (m.text || '').replace(/\s+/g, ' ').trim();
  if (m.media) text = MEDIA[m.media] + (text ? ' · ' + text : m.fileName ? ' · ' + m.fileName : '');
  if (!text) text = 'New message';
  if (text.length > 160) text = text.slice(0, 160) + '…';
  return chat?.isGroup && m.sender ? m.sender + ': ' + text : text;
}

const chatURL = (m: Message) => '/chat/' + encodeURIComponent(m.chatId) + (m.topic && m.topic > 0 ? '?topic=' + m.topic : '');

/** The user is looking at this chat right now (tab visible and focused, the chat open). */
function watching(chatId: string) {
  const s = getState();
  return document.visibilityState === 'visible' && document.hasFocus() && s.mode === 'chats' && s.open?.chat.id === chatId;
}

const seen = new Set<string>();
const MAX_AGE = 10 * 60; // seconds: older messages arriving now are history sync / catch-up, not news

export function shouldNotify(m: Message, chat: Chat | undefined, nowSec: number): boolean {
  if (m.fromMe) return false;
  if (!m.ts || nowSec - m.ts > MAX_AGE) return false;
  if (chat && (chat.archived || isMuted(chat))) return false;
  return true;
}

async function onMessage(m: Message) {
  if (!state.on) return;
  const key = m.chatId + '\u0000' + m.id;
  if (seen.has(key)) return;
  seen.add(key);
  if (seen.size > 2000) seen.clear();
  let chat = getState().chats.find(c => c.id === m.chatId);
  if (!chat) { // a new chat: its row comes with the next chat list
    try { await loadChats(); } catch { /* offline */ }
    chat = getState().chats.find(c => c.id === m.chatId);
  }
  if (!shouldNotify(m, chat, Date.now() / 1000) || watching(m.chatId)) return;
  const title = state.preview ? chat?.name || m.sender || 'Messenger' : 'Messenger';
  show({ title, body: bodyOf(m, chat, state.preview), tag: 'chat:' + m.chatId, url: chatURL(m) });
  if (state.sound) ding();
}

// ---------- favicon / app icon badge ----------
const ICON = '<rect width="100" height="100" rx="22" fill="#2f6fec"/><rect x="22" y="27" width="56" height="40" rx="14" fill="#fff"/><path d="M30 60 46 64 27 78z" fill="#fff"/><g fill="#2f6fec"><circle cx="37" cy="47" r="4.5"/><circle cx="50" cy="47" r="4.5"/><circle cx="63" cy="47" r="4.5"/></g>';
export function badgeSVG(n: number): string {
  const label = n > 99 ? '99+' : String(n);
  const badge = n > 0
    ? `<circle cx="74" cy="26" r="26" fill="#e5383b" stroke="#fff" stroke-width="4"/><text x="74" y="${label.length > 2 ? 35 : 37}" font-family="Arial,Helvetica,sans-serif" font-weight="700" font-size="${label.length > 2 ? 24 : label.length > 1 ? 30 : 34}" fill="#fff" text-anchor="middle">${label}</text>`
    : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${ICON}${badge}</svg>`;
}

// same count as the tab title (App.tsx): chats with unread messages, not archived
const unreadChats = (chats: Chat[]) => chats.reduce((n, c) => n + (c.unread > 0 && !c.archived && !c.mutedUntil ? 1 : 0), 0);
let shownBadge = -1;
function setBadge(n: number) {
  if (n === shownBadge) return;
  shownBadge = n;
  const link = document.querySelector<HTMLLinkElement>('link[rel=icon][type="image/svg+xml"]');
  if (link) link.href = 'data:image/svg+xml,' + encodeURIComponent(badgeSVG(n));
  const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
  try {
    if (n > 0) nav.setAppBadge?.(n).catch(() => {});
    else nav.clearAppBadge?.().catch(() => {});
  } catch { /* not supported */ }
}

// ---------- start ----------
type InstallEvent = Event & { prompt(): Promise<void>; userChoice: Promise<{ outcome: string }> };
let installEv: InstallEvent | null = null;

/** Show the browser's "Install app" dialog (or, on iPhone, how to do it). */
export async function installApp() {
  if (installEv) {
    const ev = installEv;
    installEv = null;
    update({ install: false });
    await ev.prompt();
    return;
  }
  toast(isIOS ? 'In Safari: Share → Add to Home Screen.' : 'Use the browser menu: Install app / Add to Home screen.');
}
export const canOfferInstall = () => !state.standalone && (state.install || isIOS);

export function startNotify() {
  setBadge(unreadChats(getState().chats));
  useStore.subscribe(s => setBadge(unreadChats(s.chats)));
  onEvent(ev => { if (ev.type === 'message') void onMessage(ev.data); });

  // the browser may block the sound until the user has interacted with the page
  const unlock = () => { if (state.on && state.sound) unlockAudio(); };
  addEventListener('pointerdown', unlock, { passive: true });
  addEventListener('keydown', unlock);

  // permission revoked in the browser's site settings while the app was open
  if (supported && 'permissions' in navigator) {
    navigator.permissions.query({ name: 'notifications' as PermissionName }).then(p => {
      p.onchange = () => {
        const perm = Notification.permission;
        update({ perm, on: state.on && perm === 'granted' });
      };
    }, () => {});
  }

  addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEv = e as InstallEvent; update({ install: true }); });
  addEventListener('appinstalled', () => { installEv = null; update({ install: false }); });
  standaloneMQ.addEventListener('change', () => update({ standalone: isStandalone() }));

  // a minimal service worker (public/sw.js): no caching, only notifications and their clicks
  if ('serviceWorker' in navigator && isSecureContext) {
    navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(r => { swReg = r; }, () => {});
    navigator.serviceWorker.addEventListener('message', e => {
      const d = e.data as { type?: string; url?: string } | null;
      if (d?.type === 'open' && typeof d.url === 'string' && d.url.startsWith('/')) go(d.url);
    });
  }
}
