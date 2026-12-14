import type { Message } from './types';

/** This browser tab, so the interaction log can tell tabs and devices apart (interactions.go). */
export const SESSION: string = (() => {
  try {
    let s = sessionStorage.getItem('session');
    if (!s) { s = Math.random().toString(36).slice(2, 10); sessionStorage.setItem('session', s); }
    return s;
  } catch { return Math.random().toString(36).slice(2, 10); }
})();

async function check(r: Response): Promise<Response> {
  if (r.status === 401) {
    location.replace('/login');
    throw new Error('Unauthorized');
  }
  if (!r.ok) throw new Error(errorText(await r.text(), r));
  return r;
}

/** The server's plain-text error, or a short "HTTP 502 …" when a proxy (Cloudflare) answered with an HTML page. */
function errorText(body: string, r: Response): string {
  body = body.trim();
  const html = (r.headers.get('Content-Type') || '').includes('text/html') || /^<(!doctype|html)/i.test(body);
  if (html) {
    const title = /<title>([^<]*)<\/title>/i.exec(body)?.[1]?.trim();
    return `HTTP ${r.status}${title ? ': ' + title : ''} (the server or tunnel is unreachable; try again)`;
  }
  return (body.length > 500 ? body.slice(0, 500) + '…' : body) || r.statusText;
}


/** GET path, or POST body as JSON when a body is given. Errors carry the server's message. */
export async function api<T = unknown>(path: string, body?: unknown): Promise<T> {
  const init: RequestInit = body === undefined ? { headers: { 'X-Session': SESSION } } : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Session': SESSION }, body: JSON.stringify(body) };
  return (await check(await fetch(path, init))).json();
}

export async function postForm<T>(path: string, form: FormData): Promise<T> {
  return (await check(await fetch(path, { method: 'POST', body: form, headers: { 'X-Session': SESSION } }))).json();
}

export const fetchOK = async (path: string) => check(await fetch(path));

const enc = encodeURIComponent;
export const chatURL = (chatId: string, rest = '') => '/api/chats/' + enc(chatId) + rest;
export const msgURL = (m: Pick<Message, 'chatId' | 'id'>, what: 'media' | 'edit' | 'react' | 'email' | 'transcript') => chatURL(m.chatId, '/messages/' + enc(m.id) + '/' + what);
