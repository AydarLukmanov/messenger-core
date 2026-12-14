// Agents → Chat view: visualisations the agent produced, shown inline (AgentChat.tsx).
// - HtmlBlock: an ```html / ```svg block of an answer, rendered live.
// - FileViz: a file the agent wrote/edited/published (.html/.svg/images), fetched from /api/herdr/file
//   (agent_files.go: only files named in that terminal's session log).
// Agent-made HTML is untrusted and runs scripts, so it lives only in iframes with sandbox="allow-scripts"
// (+ popups for links) and NEVER allow-same-origin: it gets an opaque origin and cannot reach the app's API,
// cookies or storage. "Open in new tab" wraps it in the same sandboxed iframe (a bare blob: URL would run it
// with the app's origin).
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { SESSION } from '../core/api';
import { onEscape } from '../core/escLayers';
import './agentviz.css';

const SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';
const VIEWABLE = /\.(html?|svg|png|jpe?g|gif|webp)$/i;
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
const WRITES = /write|edit|replace|patch|artifact|publish|create|save|notebook|update/i;
const READS = /read|view|image|screenshot|open/i;

/** The path if this tool item made/published a viewable file (or read an image), else null. */
export function vizPath(item: { role: string; name?: string; path?: string }): string | null {
  const p = item.path;
  if (item.role !== 'tool' || !p || !VIEWABLE.test(p)) return null;
  const n = item.name || '';
  if (WRITES.test(n)) return p;
  if (IMAGE.test(p) && READS.test(n)) return p;
  return null;
}

// ── the document put into the iframe ──

/** Reports the content height to the parent, so the frame can grow to fit (capped by CSS). */
const MEASURE = '<script>(function(){var l=0;function p(){try{var d=document.documentElement,b=document.body;' +
  'var h=Math.ceil(Math.max(d.scrollHeight,b?b.scrollHeight:0));if(h!==l){l=h;parent.postMessage({agentviz:"h",h:h},"*")}}catch(e){}}' +
  'addEventListener("load",p);addEventListener("resize",p);document.addEventListener("DOMContentLoaded",function(){' +
  'if(window.ResizeObserver){var r=new ResizeObserver(p);r.observe(document.documentElement);document.body&&r.observe(document.body)}p()});' +
  'setTimeout(p,300);setTimeout(p,1500)})()<\/script>';
const HEAD = '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><base target="_blank">' +
  '<style>:root{color-scheme:light}html{background:#fff;color:#1d1d1f}</style>';

function buildDoc(src: string, lang: 'html' | 'svg'): string {
  if (lang === 'svg' || /^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(src) && !/<html[\s>]/i.test(src)) {
    const svg = src.replace(/^\s*<\?xml[^>]*>/i, '');
    return '<!doctype html><html><head>' + HEAD + '<style>html,body{margin:0}body{display:flex;justify-content:center;padding:10px}' +
      'svg{max-width:100%;height:auto}</style>' + MEASURE + '</head><body>' + svg + '</body></html>';
  }
  const inject = HEAD + MEASURE;
  let m = /<head(\s[^>]*)?>/i.exec(src);
  if (m) return src.slice(0, m.index + m[0].length) + inject + src.slice(m.index + m[0].length);
  m = /<html(\s[^>]*)?>/i.exec(src);
  if (m) return src.slice(0, m.index + m[0].length) + '<head>' + inject + '</head>' + src.slice(m.index + m[0].length);
  m = /<!doctype[^>]*>/i.exec(src);
  if (m) return src.slice(0, m.index + m[0].length) + inject + src.slice(m.index + m[0].length);
  return '<!doctype html><html><head>' + inject + '</head><body>' + src + '</body></html>'; // a fragment
}

const escAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Opens the document in a new tab inside a sandboxed iframe (never as a same-origin blob page). */
function openDocTab(doc: string, title: string) {
  const page = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + escAttr(title) + '</title><style>html,body{margin:0;height:100%;background:#fff}' +
    'iframe{display:block;border:0;width:100%;height:100%}</style></head><body><iframe sandbox="' + SANDBOX +
    '" referrerpolicy="no-referrer" srcdoc="' + escAttr(doc) + '"></iframe></body></html>';
  openBlob(new Blob([page], { type: 'text/html' }));
}

function openBlob(b: Blob) {
  const url = URL.createObjectURL(b);
  window.open(url, '_blank', 'noopener');
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// ── pieces ──

/** True once the element has come near the viewport (then stays true). */
function useNear<T extends Element>(): [React.RefObject<T | null>, boolean] {
  const ref = useRef<T>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (near || !el) return;
    if (typeof IntersectionObserver === 'undefined') { setNear(true); return; }
    const io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) setNear(true); }, { rootMargin: '600px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [near]);
  return [ref, near];
}

/** The sandboxed frame; inline it grows with its content (up to the CSS cap), full screen it fills. */
function Frame({ doc, fill, title }: { doc: string; fill?: boolean; title: string }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [h, setH] = useState(160);
  useEffect(() => {
    if (fill) return;
    const on = (e: MessageEvent) => {
      if (e.source && e.source === ref.current?.contentWindow && e.data?.agentviz === 'h') {
        const v = Number(e.data.h);
        if (v > 0 && v < 100_000) setH(Math.max(40, v));
      }
    };
    window.addEventListener('message', on);
    return () => window.removeEventListener('message', on);
  }, [fill]);
  return <iframe ref={ref} className={'av-frame' + (fill ? ' av-fill' : '')} sandbox={SANDBOX} srcDoc={doc} title={title}
    referrerPolicy="no-referrer" style={fill ? undefined : { height: h }} />;
}

/** The full-screen overlay (Esc, ✕ or the back gesture's Esc closes). */
function Overlay({ title, onClose, onOpen, children }: { title: string; onClose: () => void; onOpen?: () => void; children: ReactNode }) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => onEscape(() => close.current()), []);
  useEffect(() => {
    const o = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = o; };
  }, []);
  return createPortal(
    <div className="av-full" role="dialog" aria-modal="true" aria-label={title}>
      <div className="av-full-bar">
        <span className="av-full-title" title={title}>{title}</span>
        {onOpen && <button className="av-btn" onClick={onOpen} title="Open in a new tab">↗</button>}
        <button className="av-btn av-close" onClick={onClose} title="Close (Esc)" aria-label="Close">✕</button>
      </div>
      <div className="av-full-body">{children}</div>
    </div>, document.body);
}

const badgeOf = (ext: string) => ext === 'htm' ? 'html' : ext === 'jpeg' ? 'jpg' : ext;

function Card({ badge, title, sub, tools, children, bodyRef }: {
  badge: string; title: string; sub?: string; tools: ReactNode; children: ReactNode; bodyRef?: React.Ref<HTMLDivElement>;
}) {
  return <div className="av-card">
    <div className="av-head">
      <span className={'av-badge av-b-' + badge}>{badge.toUpperCase()}</span>
      <span className="av-title" title={sub ? sub + '/' + title : title}>{title}</span>
      {sub && <span className="av-sub">{sub}</span>}
      <span className="av-tools">{tools}</span>
    </div>
    <div className="av-body" ref={bodyRef}>{children}</div>
  </div>;
}

function Toggle({ source, set }: { source: boolean; set: (v: boolean) => void }) {
  return <span className="av-seg" role="group">
    <button className={source ? '' : 'on'} aria-pressed={!source} onClick={() => set(false)}>Preview</button>
    <button className={source ? 'on' : ''} aria-pressed={source} onClick={() => set(true)}>Source</button>
  </span>;
}

// ── exported components ──

/** An html/svg code block of an answer, rendered live in a sandboxed iframe (created once scrolled near). */
export function HtmlBlock({ html, lang }: { html: string; lang: 'html' | 'svg' }) {
  const [ref, near] = useNear<HTMLDivElement>();
  const [source, setSource] = useState(false);
  const [full, setFull] = useState(false);
  const doc = useMemo(() => buildDoc(html, lang), [html, lang]);
  const title = useMemo(() => /<title[^>]*>([^<]{1,120})<\/title>/i.exec(html)?.[1]?.trim() || (lang === 'svg' ? 'SVG' : 'HTML'), [html, lang]);
  const open = () => openDocTab(doc, title);
  return <Card badge={lang} title={title} bodyRef={ref} tools={<>
    <Toggle source={source} set={setSource} />
    <button className="av-btn" onClick={open} title="Open in a new tab">↗</button>
    <button className="av-btn" onClick={() => setFull(true)} title="Full screen">⤢</button>
  </>}>
    {source ? <pre className="av-src">{html}</pre>
      : near ? <Frame doc={doc} title={title} /> : <div className="av-wait" />}
    {full && <Overlay title={title} onClose={() => setFull(false)} onOpen={open}><Frame doc={doc} fill title={title} /></Overlay>}
  </Card>;
}

type Loaded = { kind: 'doc'; text: string; doc: string } | { kind: 'img'; url: string; blob: Blob };

/** A file the agent produced: html/svg rendered in a sandboxed iframe, images as images. */
export function FileViz({ terminal, path }: { terminal: string; path: string }) {
  const [ref, near] = useNear<HTMLDivElement>();
  const [ver, setVer] = useState(0);
  const [data, setData] = useState<Loaded | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [source, setSource] = useState(false);
  const [full, setFull] = useState(false);
  const parts = path.split('/');
  const name = parts.pop() || path;
  const sub = parts.slice(-1)[0] || '';
  const ext = (/\.([a-z0-9]+)$/i.exec(name)?.[1] || '').toLowerCase();
  const isImg = IMAGE.test(name);

  useEffect(() => {
    if (!near) return;
    let dead = false, url = '';
    setBusy(true);
    (async () => {
      try {
        const r = await fetch('/api/herdr/file?t=' + encodeURIComponent(terminal) + '&path=' + encodeURIComponent(path), {
          credentials: 'same-origin', cache: 'no-store', headers: { 'X-Messenger': '1', 'X-Session': SESSION },
        });
        if (r.status === 401) { location.replace('/login'); return; }
        if (!r.ok) throw new Error((await r.text()).trim().slice(0, 200) || 'HTTP ' + r.status);
        if (isImg) {
          const blob = await r.blob();
          url = URL.createObjectURL(blob);
          if (!dead) setData({ kind: 'img', url, blob });
        } else {
          const text = await r.text();
          if (!dead) setData({ kind: 'doc', text, doc: buildDoc(text, ext === 'svg' ? 'svg' : 'html') });
        }
        if (!dead) setErr('');
      } catch (e) {
        if (!dead) setErr(e instanceof Error ? e.message : String(e));
      } finally {
        if (!dead) setBusy(false);
      }
    })();
    return () => { dead = true; if (url) setTimeout(() => URL.revokeObjectURL(url), 1000); };
  }, [near, ver, terminal, path, isImg, ext]);

  const open = () => {
    if (!data) return;
    if (data.kind === 'img') openBlob(data.blob);
    else openDocTab(data.doc, name);
  };
  const content = (fill: boolean) => !data ? null
    : data.kind === 'img' ? <img className={'av-img' + (fill ? ' av-fill' : '')} src={data.url} alt={name} />
      : <Frame doc={data.doc} fill={fill} title={name} />;

  return <Card badge={badgeOf(ext)} title={name} sub={sub} bodyRef={ref} tools={<>
    {data?.kind === 'doc' && <Toggle source={source} set={setSource} />}
    <button className={'av-btn' + (busy ? ' av-spin' : '')} onClick={() => setVer(v => v + 1)} title="Reload" disabled={busy}>⟳</button>
    <button className="av-btn" onClick={open} title="Open in a new tab" disabled={!data}>↗</button>
    <button className="av-btn" onClick={() => setFull(true)} title="Full screen" disabled={!data}>⤢</button>
  </>}>
    {err && <div className="av-err">{err}</div>}
    {!err && (!data ? <div className="av-wait" />
      : source && data.kind === 'doc' ? <pre className="av-src">{data.text}</pre> : content(false))}
    {full && data && <Overlay title={path} onClose={() => setFull(false)} onOpen={open}>{content(true)}</Overlay>}
  </Card>;
}
