import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { Attachment } from './herdrClient';
import { onThemeChange, termTheme } from '../core/theme';
import { FONT, attachTouchScroll, fitFont, fitSize, isMobileView, pinBottom } from './termfit';

// The live terminal inside a box (Projects → a task's agent → Terminal). Like Agents → Terminal, the device in use
// owns the size: it fits the terminal to this box on attach, when the box changes size (only in the focused window),
// on returning to the tab, and on any click/tap/key here; another viewer that takes it over is followed until used again.
// The grid always fits the box, so there is no outer scrolling: xterm keeps its own scrollback.

export function MiniTerm({ address, visible = true }: { address: string; visible?: boolean }) {
  const wrap = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const xt = useRef<Terminal | null>(null);
  const att = useRef<Attachment | null>(null);
  const [grid, setGrid] = useState({ cols: 120, rows: 40 });
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [conn, setConn] = useState<'connecting' | 'live' | string>('connecting');
  const [gen, setGen] = useState(0);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  // the size this viewer last told herdr-core, kept equal to the terminal's so typing here doesn't resize it back
  const sent = useRef({ cols: 0, rows: 0 });
  const report = (cols: number, rows: number) => {
    if (sent.current.cols === cols && sent.current.rows === rows) return;
    sent.current = { cols, rows };
    att.current?.resize(cols, rows);
  };

  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const measure = () => { if (el.clientWidth > 0 && el.clientHeight > 0) setBox({ w: el.clientWidth, h: el.clientHeight }); };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // font size: the whole grid fits the box (as in Agents), readable minimum
  const fs = fitFont(box.w, box.h, grid.cols, grid.rows);
  useEffect(() => { const t = xt.current; if (t && Math.abs((t.options.fontSize ?? 0) - fs) > 0.05) t.options.fontSize = Math.floor(fs * 10) / 10; }, [fs]);

  const claim = () => {
    const el = wrap.current, t = xt.current;
    if (!visibleRef.current || !el || !t || !att.current || el.clientWidth <= 0 || el.clientHeight <= 0) return;
    const { cols, rows } = fitSize(el.clientWidth, el.clientHeight);
    if (cols === sent.current.cols && rows === sent.current.rows) return;
    t.resize(cols, rows); report(cols, rows); setGrid({ cols, rows });
  };
  const claimRef = useRef(claim);
  claimRef.current = claim;

  useEffect(() => {
    if (!host.current) return;
    const w0 = wrap.current;
    const init = w0 && w0.clientWidth > 0 && w0.clientHeight > 0 ? fitSize(w0.clientWidth, w0.clientHeight) : undefined;
    const term = new Terminal({ fontFamily: FONT, fontSize: Math.floor(fs * 10) / 10, lineHeight: 1, scrollback: 5000, cursorBlink: false, theme: termTheme(), macOptionIsMeta: true, cols: init?.cols ?? 120, rows: init?.rows ?? 40 });
    term.open(host.current);
    xt.current = term;
    const offTheme = onThemeChange(() => { term.options.theme = termTheme(); });
    setConn('connecting');
    let retry = 0, tries = 0;
    const connect = () => {
      const w = wrap.current;
      const req = w && w.clientWidth > 0 && w.clientHeight > 0 ? fitSize(w.clientWidth, w.clientHeight) : undefined;
      att.current = new Attachment(address, 1000, {
        attached: (cols, rows) => { tries = 0; sent.current = { cols, rows }; term.reset(); term.resize(cols, rows); setGrid({ cols, rows }); setConn('live'); },
        data: b => term.write(b),
        size: (cols, rows) => { term.resize(cols, rows); setGrid({ cols, rows }); report(cols, rows); },
        closed: (why, final) => {
          setConn(why || 'disconnected');
          if (!final && tries < 20) { tries++; retry = window.setTimeout(connect, Math.min(1000 * tries, 5000)); }
        },
      }, req);
    };
    connect();
    const d1 = term.onData(s => { claimRef.current(); att.current?.send(s); });
    const d2 = term.onBinary(s => att.current?.send(Uint8Array.from(s, c => c.charCodeAt(0) & 255)));
    const offTouch = attachTouchScroll(wrap.current ?? host.current, host.current, term);
    const offPin = wrap.current ? pinBottom(wrap.current, term) : () => {};
    return () => { clearTimeout(retry); offPin(); offTouch(); offTheme(); d1.dispose(); d2.dispose(); att.current?.close(); att.current = null; term.dispose(); xt.current = null; };
  }, [address, gen]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { if (conn === 'live') claimRef.current(); }, [conn]);
  // the box changed size (window, rotation, phone keyboard): only the window in use takes the terminal
  useEffect(() => {
    if (conn !== 'live' || box.w <= 0 || box.h <= 0) return;
    const t = window.setTimeout(() => { if (document.visibilityState === 'visible' && (isMobileView() || document.hasFocus())) claimRef.current(); }, 150);
    return () => clearTimeout(t);
  }, [box.w, box.h, conn]);
  useEffect(() => { if (visible) { const r = requestAnimationFrame(() => claimRef.current()); return () => cancelAnimationFrame(r); } }, [visible]);
  useEffect(() => {
    const on = () => { if (document.visibilityState === 'visible') window.setTimeout(() => claimRef.current(), 50); };
    window.addEventListener('focus', on);
    window.addEventListener('pageshow', on);
    document.addEventListener('visibilitychange', on);
    return () => { window.removeEventListener('focus', on); window.removeEventListener('pageshow', on); document.removeEventListener('visibilitychange', on); };
  }, []);

  return (
    <div className="mt-wrap" ref={wrap} onPointerDown={() => claimRef.current()} onClick={() => { if (!isMobileView()) xt.current?.focus(); }}>
      <div className="mt-host" ref={host} />
      {conn !== 'live' && <div className="mt-conn" role="status">{conn === 'connecting' ? 'attaching…' : <>{conn} · <button type="button" className="slink" onClick={() => setGen(g => g + 1)}>attach again</button></>}</div>}
    </div>
  );
}
