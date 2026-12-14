// Shared helpers: account labels and states, time formats, chat filters.
import type { Account, Chat, Folder, MediaKind, Message, Network, Sel } from './types';
import { netName } from './nets';

const STATE: Record<string, string> = {
  connected: 'connected', connecting: 'connecting…', qr: 'scan QR', need_phone: 'log in', need_code: 'enter code',
  need_password: 'enter password', logged_out: 'logged out', pair_failed: 'QR expired', replaced: 'opened elsewhere',
  disabled: 'disabled', need_login: 'sign in', error: 'error', disconnected: 'offline',
};
export const stateLabel = (a: Account) => a.stateLabel || STATE[a.state] || a.state;
export function stateClass(s: string) {
  if (s === 'need_login') return '';
  return s === 'connected' ? 'ok' : ['connecting', 'qr', 'scanned', 'need_phone', 'need_code', 'need_password'].includes(s) ? 'warn' : 'bad';
}

export const multi = (accounts: Account[], net: Network) => accounts.filter(a => a.network === net).length > 1;
/** "Telegram", or "Telegram · Jane" once there are several Telegram accounts or we know who it is. */
export function acctName(accounts: Account[], a: Account | undefined) {
  if (!a) return '';
  const who = a.label || (multi(accounts, a.network) ? a.id : '');
  return netName(a.network) + (who ? ' · ' + who : '');
}

export const inNode = (c: Chat, net: string, acct: string) => (!net || c.network === net) && (!acct || c.account === acct);
export const inFolder = (c: Chat, f: Folder) => (f === 'archived' ? !!c.archived : f === 'unread' ? c.unread > 0 : !c.archived);
export const inSel = (c: Chat, sel: Sel) => inNode(c, sel.net, sel.acct) && inFolder(c, sel.folder);

/** A stable hue (0–359) for a name or id. */
export function hue(s: string) {
  let x = 0;
  for (const c of s) x = (x * 31 + c.codePointAt(0)!) | 0;
  return Math.abs(x) % 360;
}
export function initials(name: string) {
  const words = (name || '?').replace(/[^\p{L}\p{N}\s]/gu, '').trim().split(/\s+/);
  return words.slice(0, 2).map(w => [...w][0] || '').join('').toUpperCase() || '#';
}

const date = (ts: number) => new Date(ts * 1000);
export const clock = (ts: number) => date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
export const dayKey = (ts: number) => date(ts).toDateString();
export const dayLabel = (ts: number, year = false) =>
  date(ts).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: year ? 'numeric' : undefined });
/** Time today, weekday this week, else the date. */
export function shortTime(ts: number) {
  const d = date(ts), now = new Date();
  if (d.toDateString() === now.toDateString()) return clock(ts);
  if (+now - +d < 6 * 864e5) return d.toLocaleDateString([], { weekday: 'short' });
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

export const MEDIA_ICON: Record<MediaKind, string> = { photo: '📷', video: '🎬', audio: '🎵', voice: '🎤', sticker: '🏷️', document: '📎' };

// Media messages are stored as "<label> <caption>"; only the caption can be edited.
function mediaPrefix(m: Message) {
  const labels: Partial<Record<MediaKind, string>> = {
    photo: '📷 Photo', video: '🎥 Video', audio: '🎵 Audio', voice: '🎤 Voice message', document: m.fileName ? '📄 ' + m.fileName : '📎 File',
  };
  return (m.media && labels[m.media]) || '';
}
export function editableText(m: Message) {
  const p = mediaPrefix(m), t = m.text || '';
  if (p && t === p) return '';
  return p && t.startsWith(p + ' ') ? t.slice(p.length + 1) : t;
}

export const isTouch = matchMedia('(pointer: coarse)');
export const isPhone = matchMedia('(max-width: 760px)');

// copyText copies to the clipboard. Over plain http from another device (the tailnet address)
// navigator.clipboard doesn't exist, so it falls back to a hidden textarea + execCommand.
export function copyText(text: string): Promise<void> {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  return ok ? Promise.resolve() : Promise.reject(new Error('copy failed'));
}
