// Rich content in chats: photos (folded until opened), the gallery / lightbox,
// video and audio / voice players, file cards, link previews, location and contact cards.
import { Linked, hasWebLink } from './Linked';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api, fetchOK, msgURL, SESSION } from '../core/api';
import { errToast, setState, toast, useStore } from '../core/store';
import { onEscape } from '../core/escLayers';
import { isEditable } from '../phone/keyboard';
import type { Message } from '../core/types';
import './media.css';

// ---------- shared helpers ----------

const msgsBox = () => document.getElementById('msgs');
const nearBottom = (b: HTMLElement | null) => !!b && b.scrollHeight - b.scrollTop - b.clientHeight < 80;

/** Downloads (once) a media URL into a blob URL; the gallery and the chat share it. */
const blobs = new Map<string, Promise<string>>();
const readyBlobs = new Map<string, string>();
const sizes = new Map<string, number>();
function blobURL(url: string): Promise<string> {
  let p = blobs.get(url);
  if (!p) {
    p = fetchOK(url).then(r => r.blob()).then(b => {
      sizes.set(url, b.size);
      const u = URL.createObjectURL(b);
      readyBlobs.set(url, u);
      return u;
    });
    p.catch(() => blobs.delete(url));
    blobs.set(url, p);
  }
  return p;
}

/** Pre-seeds the photo blob cache from a local File so a just-sent photo appears with zero flicker. */
export function seedMediaBlob(url: string, file: Blob) {
  if (readyBlobs.has(url)) return;
  const u = URL.createObjectURL(file);
  readyBlobs.set(url, u);
  sizes.set(url, file.size);
  blobs.set(url, Promise.resolve(u));
}

// a few downloads at a time, so opening a chat full of photos doesn't flood the network (Telegram rate limits)
let active = 0;
const waiting: (() => void)[] = [];
async function queued<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= 3) await new Promise<void>(r => waiting.push(r));
  active++;
  try { return await fn(); } finally { active--; waiting.shift()?.(); }
}

/** Calls fn once the element is within reach of the scroll position. */
function useVisible(ref: React.RefObject<HTMLElement | null>, fn: () => void, on = true) {
  const cb = useRef(fn);
  cb.current = fn;
  useEffect(() => {
    const el = ref.current;
    if (!on || !el) return;
    const io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) { io.disconnect(); cb.current(); } },
      { root: el.closest('#msgs'), rootMargin: '600px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [on]);
}

export function fmtSize(n?: number): string {
  if (!n || n < 0) return '';
  if (n < 1024) return n + ' B';
  const u = ['KB', 'MB', 'GB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < 2);
  return (n < 10 ? n.toFixed(1) : Math.round(n)) + ' ' + u[i];
}

const fmtTime = (s: number) => !isFinite(s) || s < 0 ? '0:00' : Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');

/** Keeps the chat where it was when something above the visible part grows (Safari has no scroll anchoring). */
function keepPlace(el: HTMLElement | null, h0: number, stick: boolean) {
  const b = msgsBox();
  if (!el || !b || !b.contains(el)) return;
  if (stick) { b.scrollTop = b.scrollHeight; return; }
  const d = el.offsetHeight - h0;
  if (d && el.getBoundingClientRect().bottom <= b.getBoundingClientRect().top + 4) b.scrollTop += d;
}

// ---------- the media of a message ----------

/** A message's photo / video / audio / voice note / file. */
export function Media({ m, autoShow }: { m: Message; autoShow?: boolean }) {
  const mime = m.mime || '';
  if (m.media === 'photo' || (m.media === 'document' && /^image\/(png|jpe?g|gif|webp|avif|bmp)$/.test(mime))) {
    return <Photo key={msgURL(m, 'media')} m={m} />;
  }
  if (m.media === 'video' || mime.startsWith('video/')) return <Video m={m} autoShow={!!autoShow} />;
  if (m.media === 'voice' || m.media === 'audio' || mime.startsWith('audio/')) return <Audio m={m} autoShow={!!autoShow} />;
  return <FileCard m={m} />;
}

/** The text to show beside media: the network's "📷 Photo" style label is dropped when the media itself is shown. */
export function captionOf(m: Message): string {
  const t = m.text || '';
  if (!m.media || m.media === 'sticker') return t;
  const label = /^(📷 Photo|🎥 Video|🎤 Voice message|🎵 Audio|📎 File|📎 Media|🖌️ Drawing|GIF)(?=$|[\s\n])/u.exec(t)?.[0]
    || (m.fileName && t.startsWith('📄 ' + m.fileName) ? '📄 ' + m.fileName : '')
    || (m.fileName && t.startsWith('📎 ' + m.fileName) ? '📎 ' + m.fileName : '');
  return label ? t.slice(label.length).trim() : t;
}

function Photo({ m }: { m: Message }) {
  const url = msgURL(m, 'media');
  const [open, setOpen] = useState(false);
  const [st, setSt] = useState<'' | 'loading' | 'failed' | string>(() => readyBlobs.get(url) || '');
  const ref = useRef<HTMLDivElement>(null);
  const h0 = useRef(0), stick = useRef(false);
  const load = useCallback((manual: boolean) => {
    const cached = readyBlobs.get(url);
    if (cached) { setSt(cached); return; }
    setSt('loading');
    queued(() => blobURL(url)).then(u => {
      h0.current = ref.current?.offsetHeight || 0;
      stick.current = nearBottom(msgsBox());
      setSt(u);
    }, e => { setSt('failed'); if (manual) errToast('Photo: ')(e); });
  }, [url]);
  const ready = st.startsWith('blob:');
  return (
    <div ref={ref} className={'md-photo' + (ready ? '' : ' wait')} data-gal={url} data-name={m.fileName || ''} data-mid={m.id}>
      <button type="button" className="md-photo-toggle" aria-expanded={open} onClick={() => {
        h0.current = ref.current?.offsetHeight || 0;
        stick.current = nearBottom(msgsBox());
        setOpen(!open);
        if (!open && !ready && st !== 'loading') load(true);
      }}>
        <span aria-hidden="true">{open ? '▾' : '▸'}</span>
        <span>{open ? 'Hide image' : 'Show image'}{m.fileName ? ' · ' + m.fileName : ''}</span>
      </button>
      {open && (ready
        ? <button type="button" className="md-photo-view" aria-label="Open image in photo viewer" onClick={() => openGallery(ref.current!)}>
          <img className="mv" alt={m.fileName || 'Photo'} src={st}
            onLoad={() => keepPlace(ref.current, h0.current, stick.current)} />
        </button>
        : <button type="button" className="md-photo-status" disabled={st === 'loading'} onClick={() => load(true)}>
          {st === 'loading' ? 'Loading…' : 'Couldn’t load image · Retry'}
        </button>)}
    </div>
  );
}

function Video({ m, autoShow }: { m: Message; autoShow: boolean }) {
  const url = msgURL(m, 'media');
  const [on, setOn] = useState(autoShow);
  const [st, setSt] = useState<'' | 'ready' | 'failed'>('');
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(false);
  if (!on || st === 'failed') {
    return <div ref={ref} className="md-card video">
      <button type="button" className="md-play" title="Play video" aria-label="Play video" onClick={() => { stick.current = nearBottom(msgsBox()); setSt(''); setOn(true); }}>{st === 'failed' ? '⚠' : '▶'}</button>
      <div className="md-meta"><div className="md-name">{m.fileName || 'Video'}</div><div className="md-sub">{st === 'failed' ? 'Couldn’t load · click ▶ to retry' : <Size m={m} prefix="Video" />}</div></div>
      <Download m={m} />
    </div>;
  }
  return (
    <div ref={ref} className={'md-video' + (st ? '' : ' wait')}>
      <video className="mv" controls autoPlay playsInline preload="metadata" src={url}
        onLoadedMetadata={() => { setSt('ready'); if (stick.current) msgsBox()?.scrollTo({ top: 1e9 }); }}
        onError={() => { setSt('failed'); toast('Video: could not load it (expired, or the account is offline)'); }} />
      {!st && <span className="md-loading">Loading…</span>}
      <Download m={m} />
    </div>
  );
}

// ---------- audio and voice notes ----------

const RATES = [1, 1.5, 2];
const rateStore = (() => {
  let rate = Number(localStorage.getItem('mediaRate')) || 1;
  const subs = new Set<() => void>();
  return {
    get: () => rate,
    set: (r: number) => { rate = r; try { localStorage.setItem('mediaRate', String(r)); } catch { /* private mode */ } subs.forEach(f => f()); },
    sub: (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; },
  };
})();
let nowPlaying: HTMLAudioElement | null = null;
const players = new WeakMap<Element, () => void>(); // voice notes: play the next one when one ends

function Audio({ m, autoShow }: { m: Message; autoShow: boolean }) {
  const url = msgURL(m, 'media');
  const voice = m.media === 'voice';
  const el = useRef<HTMLAudioElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const [src, setSrc] = useState('');
  const [st, setSt] = useState<'' | 'loading' | 'playing' | 'paused' | 'failed'>('');
  const [t, setT] = useState(0), [dur, setDur] = useState(0);
  const rate = useSyncExternalStore(rateStore.sub, rateStore.get);
  useEffect(() => { if (el.current) el.current.playbackRate = rate; }, [rate, src]);
  const play = useCallback(() => {
    const a = el.current;
    if (!a) return;
    if (!src) { setSrc(url); setSt('loading'); return; } // onCanPlay starts it
    if (a.paused) a.play().catch(() => {}); else a.pause();
  }, [src, url]);
  useEffect(() => { const r = root.current; if (r) players.set(r, play); }, [play]);
  useEffect(() => { if (autoShow) play(); }, []);
  const onPlay = () => { if (nowPlaying && nowPlaying !== el.current) nowPlaying.pause(); nowPlaying = el.current; setSt('playing'); };
  const onEnded = () => {
    setSt('paused'); setT(0);
    if (!voice || !root.current) return;
    const all = [...document.querySelectorAll('.md-audio.voice')];
    const next = all[all.indexOf(root.current) + 1];
    if (next) players.get(next)?.();
  };
  const seek = (v: number) => { const a = el.current; if (a && src && isFinite(a.duration)) { a.currentTime = v; setT(v); } };
  const total = dur || 0;
  return (<div className="md-audio-wrap">
    <div ref={root} className={'md-audio' + (voice ? ' voice' : '')}>
      <button type="button" className="md-play" aria-label={st === 'playing' ? 'Pause' : 'Play'} title={st === 'failed' ? 'Couldn’t load: retry' : st === 'playing' ? 'Pause' : 'Play'}
        disabled={st === 'loading'} onClick={() => { if (st === 'failed') { setSrc(''); setSt(''); setTimeout(() => { setSrc(url); setSt('loading'); }); } else play(); }}>
        {st === 'loading' ? '…' : st === 'failed' ? '⚠' : st === 'playing' ? '❚❚' : '▶'}
      </button>
      <div className="md-track">
        {!voice && <div className="md-name" title={m.fileName}>{m.fileName || 'Audio'}</div>}
        <input type="range" min={0} max={total || 1} step={0.1} value={Math.min(t, total || 1)} disabled={!total} aria-label="Position"
          style={{ '--p': (total ? (t / total) * 100 : 0) + '%' } as React.CSSProperties}
          onChange={e => seek(Number(e.target.value))} />
        <div className="md-sub">
          {st === 'failed' ? 'Couldn’t load' : src ? fmtTime(t) + (total ? ' / ' + fmtTime(total) : '') : voice ? 'Voice message' : <Size m={m} prefix="Audio" />}
        </div>
      </div>
      <TranscribeButton m={m} />
      <button type="button" className="md-rate" title="Playback speed" onClick={() => rateStore.set(RATES[(RATES.indexOf(rate) + 1) % RATES.length] || 1)}>{rate}×</button>
      {!voice && <Download m={m} />}
      {src && <audio ref={el} src={src} preload="auto"
        onCanPlay={() => { if (st === 'loading') el.current?.play().catch(() => setSt('paused')); }}
        onLoadedMetadata={e => { setDur(e.currentTarget.duration); e.currentTarget.playbackRate = rateStore.get(); }}
        onDurationChange={e => { if (isFinite(e.currentTarget.duration)) setDur(e.currentTarget.duration); }}
        onTimeUpdate={e => setT(e.currentTarget.currentTime)} onPlay={onPlay} onPause={() => setSt(s => s === 'playing' ? 'paused' : s)}
        onEnded={onEnded} onError={() => { setSt('failed'); toast((voice ? 'Voice message' : 'Audio') + ': could not load it'); }} />}
      {!src && <audio ref={el} />}
    </div>
    <Transcript m={m} />
  </div>);
}

// ---------- voice → text (voice_transcribe.go, ChatGPT dictation) ----------

type TState = { text?: string; busy?: boolean; err?: string };
const tStates = new Map<string, TState>();
const tSubs = new Set<() => void>();
const tSet = (url: string, v: TState) => { tStates.set(url, v); tSubs.forEach(f => f()); };
const tSub = (f: () => void) => { tSubs.add(f); return () => { tSubs.delete(f); }; };
function useTranscript(m: Message) {
  const url = msgURL(m, 'transcript');
  const st = useSyncExternalStore(tSub, () => tStates.get(url));
  return { url, st };
}
function transcribe(url: string) {
  if (tStates.get(url)?.busy) return;
  tSet(url, { busy: true });
  api<{ text: string }>(url, {}).then(r => tSet(url, { text: r.text }))
    .catch(e => { tSet(url, { err: String(e?.message || e) }); errToast(e); });
}
function TranscribeButton({ m }: { m: Message }) {
  const { url, st } = useTranscript(m);
  if (st?.text) return null;
  return <button type="button" className="md-rate md-tr" title={st?.err ? 'Transcription failed: ' + st.err + ' (retry)' : 'Transcribe to text'}
    disabled={st?.busy} onClick={() => transcribe(url)}>{st?.busy ? '…' : st?.err ? '⚠' : 'Aa'}</button>;
}
function Transcript({ m }: { m: Message }) {
  const { url, st } = useTranscript(m);
  const ref = useRef<HTMLDivElement>(null);
  useVisible(ref, () => { // a cached transcript shows by itself
    if (tStates.has(url)) return;
    tSet(url, {});
    fetch(url, { headers: { 'X-Session': SESSION } }).then(r => r.ok ? r.json() : null)
      .then(r => { if (r?.text && !tStates.get(url)?.text) tSet(url, { text: r.text }); }).catch(() => {});
  });
  return <div ref={ref} className="md-transcript">{st?.busy ? <span className="md-sub">Transcribing…</span> : st?.text && <Linked text={st.text} />}</div>;
}

// ---------- files ----------

const FILE_ICONS: [RegExp, string][] = [
  [/\.(pdf)$/i, '📕'], [/\.(docx?|odt|rtf|pages)$/i, '📘'], [/\.(xlsx?|ods|csv|numbers)$/i, '📗'], [/\.(pptx?|odp|key)$/i, '📙'],
  [/\.(zip|rar|7z|tar|gz|tgz|bz2|xz)$/i, '🗜'], [/\.(apk|exe|dmg|pkg|msi|deb|ipa)$/i, '⚙'], [/\.(txt|md|log|json|xml|ya?ml)$/i, '📄'],
  [/\.(jpe?g|png|gif|webp|heic|svg|bmp|tiff?)$/i, '🖼'], [/\.(mp4|mov|mkv|webm|avi)$/i, '🎞'], [/\.(mp3|m4a|ogg|opus|wav|flac|aac)$/i, '🎵'],
];
const fileIcon = (name: string, mime: string) => FILE_ICONS.find(([re]) => re.test(name))?.[1]
  || (mime.startsWith('image/') ? '🖼' : mime.startsWith('video/') ? '🎞' : mime.startsWith('audio/') ? '🎵' : mime === 'application/pdf' ? '📕' : '📄');
const fileType = (name: string, mime: string) => /\.([a-z0-9]{1,6})$/i.exec(name)?.[1]?.toUpperCase() || mime.split('/')[1]?.split(/[;+.]/)[0]?.toUpperCase() || 'File';

/** Size of a message's file, when the server knows it (cached copy, or WhatsApp's message). */
const infos = new Map<string, Promise<{ size?: number }>>();
function Size({ m, prefix }: { m: Message; prefix: string }) {
  const url = msgURL(m, 'media');
  const [n, setN] = useState(sizes.get(url));
  const ref = useRef<HTMLSpanElement>(null);
  useVisible(ref, () => {
    if (n !== undefined) return;
    let p = infos.get(url);
    if (!p) { p = api<{ size?: number }>(url + 'info').catch(() => ({})); infos.set(url, p); }
    p.then(i => { if (i.size) setN(i.size); });
  });
  return <span ref={ref}>{prefix}{n ? ' · ' + fmtSize(n) : ''}</span>;
}

function Download({ m }: { m: Message }) {
  return <a className="md-dl" href={msgURL(m, 'media')} download={m.fileName || ''} title="Download" aria-label="Download"
    onClick={e => e.stopPropagation()}>⤓</a>;
}

function FileCard({ m }: { m: Message }) {
  const name = m.fileName || 'File', mime = m.mime || '';
  const open = () => window.open(msgURL(m, 'media'), '_blank', 'noopener');
  return (
    <div className="md-card file">
      <button type="button" className="md-icon" title={'Open ' + name} onClick={open}>{fileIcon(name, mime)}</button>
      <div className="md-meta" role="button" tabIndex={0} title={'Open ' + name} onClick={open} onKeyDown={e => { if (e.key === 'Enter') open(); }}>
        <div className="md-name">{name}</div>
        <div className="md-sub"><Size m={m} prefix={fileType(name, mime)} /></div>
      </div>
      <Download m={m} />
    </div>
  );
}

// ---------- location and contact cards (texts made by media_labels.go / zalo.go) ----------

const LOC_RE = /^📍 Location(?: (-?\d{1,3}\.\d+), (-?\d{1,3}\.\d+))?\s*([\s\S]*)$/u;
const CONTACT_RE = /^👤 (.+?)(?: · (\+?[\d][\d ()\-.]{3,}))?$/u;

/** A location or contact card for messages whose text says so, else null. */
export function richCard(m: Message): React.ReactNode | null {
  if (m.media || !m.text) return null;
  const loc = LOC_RE.exec(m.text);
  if (loc) {
    const [, lat, lon, place] = loc;
    const q = lat ? lat + ',' + lon : place.trim();
    if (!q) return null;
    const href = lat ? 'https://www.openstreetmap.org/?mlat=' + lat + '&mlon=' + lon + '#map=16/' + lat + '/' + lon
      : 'https://www.openstreetmap.org/search?query=' + encodeURIComponent(q);
    const gmaps = 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(q);
    return (
      <div className="md-card loc">
        <a className="md-icon" href={href} target="_blank" rel="noopener noreferrer" title="Open in OpenStreetMap" onClick={e => e.stopPropagation()}>📍</a>
        <div className="md-meta">
          <div className="md-name"><Linked text={place.trim() || 'Location'} /></div>
          {lat && <div className="md-sub">{lat}, {lon}</div>}
          <div className="md-links">
            <a href={href} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()}>OpenStreetMap</a>
            <a href={gmaps} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()}>Google Maps</a>
          </div>
        </div>
      </div>
    );
  }
  const c = CONTACT_RE.exec(m.text);
  if (c && !c[1].includes('\n')) {
    const [, name, phone] = c;
    if (!phone && hasWebLink(name)) return <Linked text={name} />;
    const tel = phone?.replace(/[^\d+]/g, '');
    return (
      <div className="md-card contact">
        <span className="md-icon avatar">{name.trim()[0]?.toUpperCase() || '👤'}</span>
        <div className="md-meta">
          <div className="md-name"><Linked text={name} /></div>
          <div className="md-sub">{phone ? <a href={'tel:' + tel} onClick={e => e.stopPropagation()}>{phone}</a> : 'Contact'}</div>
        </div>
        {phone && <button type="button" className="md-dl" title="Copy number" aria-label="Copy number"
          onClick={() => navigator.clipboard?.writeText(phone).then(() => toast('Number copied'), () => toast('Could not copy'))}>⧉</button>}
      </div>
    );
  }
  return null;
}

// ---------- link previews (web_linkpreview.go) ----------

interface Preview { url?: string; siteName?: string; title?: string; description?: string; hasImage?: boolean }
const previews = new Map<string, Promise<Preview>>();
const FIRST_URL = /https?:\/\/[^\s<>"' ]+[^\s<>"'.,;:!?)\]} ]/i;
// links that do something when opened (sign-in, confirm, unsubscribe, one-time tokens) are never fetched
const SENSITIVE = /(token|signin|sign-in|login|logout|auth|verify|confirm|reset|unsubscribe|magic|otp|invite|password|activate|download)/i;

export function previewableURL(text: string): string {
  const u = FIRST_URL.exec(text || '')?.[0];
  if (!u || u.length > 2000) return '';
  try {
    const p = new URL(u);
    if (SENSITIVE.test(p.pathname + p.search)) return '';
    if (/^(localhost|[\d.]+|\[.*\])$/i.test(p.hostname) || !p.hostname.includes('.')) return '';
    return p.href;
  } catch { return ''; }
}

/** A preview card under a message's first link: site, title, description, picture. Fetched when scrolled into view. */
export function LinkPreview({ text }: { text: string }) {
  const url = previewableURL(text);
  const [p, setP] = useState<Preview | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useVisible(ref, () => {
    let pr = previews.get(url);
    if (!pr) { pr = api<Preview>('/api/linkpreview?url=' + encodeURIComponent(url)).catch(() => ({})); previews.set(url, pr); }
    const stick = nearBottom(msgsBox());
    pr.then(v => { setP(v); if (stick && v.title) requestAnimationFrame(() => { const b = msgsBox(); if (b) b.scrollTop = b.scrollHeight; }); });
  }, !!url);
  if (!url) return null;
  if (!p?.title && !p?.description) return <div ref={ref} className="md-lp-probe" />;
  const img = p.hasImage ? '/api/linkpreview/image?url=' + encodeURIComponent(url) : '';
  return (
    <a ref={ref as unknown as React.RefObject<HTMLAnchorElement>} className="md-lp" href={url} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()}>
      <div className="md-lp-text">
        {p.siteName && <div className="md-lp-site">{p.siteName}</div>}
        {p.title && <div className="md-lp-title">{p.title}</div>}
        {p.description && <div className="md-lp-desc">{p.description}</div>}
      </div>
      {img && <img className="md-lp-img" alt="" loading="lazy" src={img} onError={e => { e.currentTarget.style.display = 'none'; }} />}
    </a>
  );
}

// ---------- gallery / lightbox ----------

interface Item { url: string; name: string; direct?: boolean } // direct: shown as is (not fetched into a blob)
interface Gallery { items: Item[]; i: number }
const gal = (() => {
  let g: Gallery | null = null;
  const subs = new Set<() => void>();
  return {
    get: () => g,
    set: (v: Gallery | null) => { g = v; subs.forEach(f => f()); },
    sub: (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; },
  };
})();

/** Opens the lightbox on a photo, with every photo of the chat that is loaded (shown or not) to page through. */
export function openGallery(el: HTMLElement) {
  const scope = el.closest('#msgs') || document.body;
  const all = [...scope.querySelectorAll<HTMLElement>('[data-gal]')];
  const items = all.map(e => ({ url: e.dataset.gal!, name: e.dataset.name || '' }));
  gal.set({ items, i: Math.max(0, all.indexOf(el)) });
}

/** Opens one picture (a task screenshot, a Drive or X image…) in the same zoomable viewer. */
export function openImage(url: string, name = '') {
  gal.set({ items: [{ url, name, direct: true }], i: 0 });
}

/** Full-screen photo viewer: ← → (or swipe) between the chat's photos, wheel / double-click / + − to zoom, drag to pan, ⤓ download. */
export function Lightbox() {
  const g = useSyncExternalStore(gal.sub, gal.get);
  const [src, setSrc] = useState<Record<string, string | 'failed'>>({});
  const [z, setZ] = useState(1), [pan, setPan] = useState({ x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; px: number; py: number; moved: boolean; touch?: boolean } | null>(null);
  const pinch = useRef<{ d: number; z: number } | null>(null);
  const item = g?.items[g.i];
  const go = useCallback((d: number) => {
    const c = gal.get();
    if (!c) return;
    const i = c.i + d;
    if (i < 0 || i >= c.items.length) return;
    gal.set({ ...c, i });
  }, []);
  const close = useCallback(() => gal.set(null), []);
  const zoom = useCallback((f: number | 'reset') => {
    if (f === 'reset') { setZ(1); setPan({ x: 0, y: 0 }); return; }
    setZ(v => { const n = Math.min(8, Math.max(1, v * f)); if (n === 1) setPan({ x: 0, y: 0 }); return n; });
  }, []);
  useEffect(() => { setZ(1); setPan({ x: 0, y: 0 }); }, [item?.url]);
  // load this photo and its neighbours
  useEffect(() => {
    if (!g) return;
    for (const j of [g.i, g.i + 1, g.i - 1]) {
      const it = g.items[j];
      if (!it || src[it.url]) continue;
      if (it.direct) { setSrc(s => ({ ...s, [it.url]: it.url })); continue; }
      queued(() => blobURL(it.url)).then(u => setSrc(s => ({ ...s, [it.url]: u })), () => setSrc(s => ({ ...s, [it.url]: 'failed' })));
    }
  }, [g]);
  useEffect(() => {
    if (!g) return;
    const key = (e: KeyboardEvent) => {
      const k = e.key;
      const map: Record<string, () => void> = {
        ArrowLeft: () => go(-1), ArrowRight: () => go(1), '+': () => zoom(1.5), '=': () => zoom(1.5), '-': () => zoom(1 / 1.5), '0': () => zoom('reset'),
      };
      if (!map[k] || e.metaKey || e.ctrlKey || e.altKey || isEditable(e.target as Element)) return; // typing in Go to… (⌘K) on top
      e.preventDefault(); e.stopImmediatePropagation(); // the app's own Esc / arrow handling must not also act
      map[k]();
    };
    addEventListener('keydown', key, true);
    return () => removeEventListener('keydown', key, true);
  }, [!!g]);
  useEffect(() => (g ? onEscape(close) : undefined), [!!g]);
  // another chat or view (e.g. the phone's back gesture): the viewer of the old chat's photos closes
  const where = useStore(s => s.mode + '|' + (s.open?.key ?? ''));
  useEffect(() => { if (gal.get()) gal.set(null); }, [where]);
  // setState({ viewer: url }) elsewhere (task screenshots, Drive, X) opens here too, before the old plain viewer paints
  const viewer = useStore(s => s.viewer);
  useLayoutEffect(() => { if (viewer) { openImage(viewer); setState({ viewer: '' }); } }, [viewer]);
  if (!g || !item) return null;
  const s = src[item.url];
  const fname = item.name || 'photo-' + (g.i + 1) + '.jpg';
  const down = (e: React.PointerEvent) => {
    if ((e.target as Element).closest('button, a')) return;
    drag.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y, moved: false, touch: e.pointerType === 'touch' };
  };
  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || pinch.current) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (Math.abs(dx) + Math.abs(dy) > 6) d.moved = true;
    if (z > 1) setPan({ x: d.px + dx, y: d.py + dy });
  };
  const up = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (z === 1 && d.moved) {
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) go(dx < 0 ? 1 : -1); // swipe
      else if (d.touch && dy > 90) close(); // swipe down
      return;
    }
    if (!d.moved && (e.target as Element).classList.contains('md-lb-stage')) close(); // click on the backdrop
  };
  const touches = (e: React.TouchEvent) => {
    if (e.touches.length !== 2) { pinch.current = null; return; }
    const [a, b] = [e.touches[0], e.touches[1]];
    const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    if (!pinch.current) { pinch.current = { d, z }; drag.current = null; return; }
    const n = Math.min(8, Math.max(1, pinch.current.z * d / pinch.current.d));
    setZ(n);
    if (n === 1) setPan({ x: 0, y: 0 });
  };
  return (
    <div className="md-lb" role="dialog" aria-modal="true" aria-label="Photo viewer">
      <div className="md-lb-bar">
        <span className="md-lb-n">{g.i + 1} / {g.items.length}</span>
        <span className="md-lb-name">{item.name}</span>
        <button type="button" title="Zoom out (−)" aria-label="Zoom out" disabled={z <= 1} onClick={() => zoom(1 / 1.5)}>−</button>
        <button type="button" title="Actual size / fit (0)" aria-label="Reset zoom" onClick={() => zoom(z > 1 ? 'reset' : 2)}>{Math.round(z * 100)}%</button>
        <button type="button" title="Zoom in (+)" aria-label="Zoom in" disabled={z >= 8} onClick={() => zoom(1.5)}>+</button>
        <a href={s && s !== 'failed' ? s : item.url} download={fname} title="Download" aria-label="Download">⤓</a>
        <button type="button" title="Close (Esc)" aria-label="Close" onClick={close}>✕</button>
      </div>
      <div className="md-lb-stage" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => { drag.current = null; }}
        onTouchStart={touches} onTouchMove={touches} onTouchEnd={touches}
        onWheel={e => { if (e.deltaY) zoom(e.deltaY < 0 ? 1.15 : 1 / 1.15); }}
        onDoubleClick={() => zoom(z > 1 ? 'reset' : 2.5)}>
        {s === 'failed' ? <div className="md-lb-msg">Couldn’t load this photo</div>
          : s ? <img src={s} alt={item.name || 'Photo'} draggable={false}
            style={{ transform: 'translate(' + pan.x + 'px,' + pan.y + 'px) scale(' + z + ')', cursor: z > 1 ? 'grab' : 'zoom-in' }} />
            : <div className="md-lb-msg">Loading…</div>}
        {g.i > 0 && <button type="button" className="md-lb-prev" title="Previous (←)" aria-label="Previous photo" onClick={() => go(-1)}>‹</button>}
        {g.i < g.items.length - 1 && <button type="button" className="md-lb-next" title="Next (→)" aria-label="Next photo" onClick={() => go(1)}>›</button>}
      </div>
    </div>
  );
}
