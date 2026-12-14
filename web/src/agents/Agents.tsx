import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { openAttachTask } from '../projects/AskAgent';
import { Attachment, HerdrError, applyEvent, follow, herdr, machineOf, machines, programOf, shq, statusOf, summary, templates, whereOf } from './herdrClient';
import type { AgentStatus, HMachine, HTemplate, HTerminal } from './herdrClient';
import { replaceNext } from '../core/router';
import { errToast, setState, toast, useStore } from '../core/store';
import { IconButton, Menu, MenuItem, confirmDialog } from '../ui';
import { AgentChat, AgentStatusBar, noteSent } from './AgentChat';
import { DictateButton } from '../voice/DictateButton';
import { SHOT_ACCEPT, ShotStrip, addShots, clipboardShots, joinWithShots, uploadAgentShots } from '../projects/ScreenshotPicker';
import { onThemeChange, termTheme } from '../core/theme';
import { isTouch } from '../core/util';
import { GPTDictation, TALK_PRESETS, Voice, setTalkPreset, talkKeys, talkPresetFor, unlockAudio, vlog } from '../voice/voice';
import type { VoiceState } from '../voice/voice';
import { FONT, attachTouchScroll, fitFont, fitSize, isMobileView, pinBottom } from './termfit';
import './agents.css';

const SEL_KEY = 'hd.sel';
const VIEW_KEY = 'hd.view';
type ViewMode = 'chat' | 'term';

/** Agents: herdr-core's terminals (Herdr.app's spaces and tabs, here and on added machines), one of them live. */
export function Agents({ visible = true }: { visible?: boolean }) {
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const [terms, setTerms] = useState(new Map<string, HTerminal>());
  const [mach, setMach] = useState<HMachine[]>([]);
  const [down, setDown] = useState('');
  const [loaded, setLoaded] = useState(false);
  const sel = useStore(s => s.agent); // in the URL too (router.ts)
  const setSel = (agent: string) => setState({ agent });
  // a terminal just started here: keep it selected until its first event lists it (the fallback below would pick another)
  const fresh = useRef({ addr: '', until: 0 });
  const openNew = (agent: string) => { fresh.current = { addr: agent, until: Date.now() + 15000 }; setSel(agent); };
  const [side, setSide] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const [line, setLine] = useState('');
  // Chat: the agent's conversation as messages (AgentChat), over the terminal; Terminal: xterm itself
  const [view, setViewState] = useState<ViewMode>(() => (localStorage.getItem(VIEW_KEY) === 'term' ? 'term' : 'chat'));
  const viewRef = useRef(view);
  viewRef.current = view;
  const lineRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const setView = (v: ViewMode) => {
    setViewState(v); localStorage.setItem(VIEW_KEY, v);
    if (!isMobileView()) requestAnimationFrame(() => { if (v === 'term') xt.current?.focus(); else lineRef.current?.focus(); });
  };
  // the chat's textarea grows with its text (max-height in agentchat.css caps it at 8 rows). Empty: its
  // natural one-row height from CSS. While hidden (another tab, no terminal yet) it measures 0, so it is
  // measured again when it shows up instead of being left 0px tall.
  const fitLine = () => {
    const el = lineRef.current;
    if (!el || el.tagName !== 'TEXTAREA') return;
    el.style.height = '';
    if (!el.value || !el.scrollHeight) return;
    el.style.height = el.scrollHeight + (el.offsetHeight - el.clientHeight) + 'px';
  };
  useLayoutEffect(fitLine, [line, view, visible]);
  useEffect(() => {
    const el = lineRef.current;
    if (!el || el.tagName !== 'TEXTAREA' || typeof ResizeObserver === 'undefined') return;
    let w = el.clientWidth;
    const ro = new ResizeObserver(() => { if (el.clientWidth !== w) { w = el.clientWidth; fitLine(); } });
    ro.observe(el);
    return () => ro.disconnect();
  }, [view]); // eslint-disable-line react-hooks/exhaustive-deps
  const [creating, setCreating] = useState<boolean | HTerminal>(false); // true, or a terminal whose machine + folder it starts from
  const [more, setMore] = useState<{ x: number; y: number } | null>(null); // the header's ⋯ menu
  const [pick, setPick] = useState(false); // phone: the list as a full-screen sheet
  const choose = (address: string) => { setSel(address); setPick(false); setState({ navOpen: false }); };
  const chooseNew = (address: string) => { openNew(address); setPick(false); setState({ navOpen: false }); };
  useEffect(() => { // Esc closes the phone's list sheet
    if (!visible || !pick) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setPick(false); } };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, [visible, pick]);
  const [textView, setTextView] = useState<string | null>(null); // the terminal as plain text: selectable on phones, where xterm isn't
  const [voice, setVoice] = useState<VoiceState>('off');
  const [level, setLevel] = useState(0);
  const [voiceInfo, setVoiceInfo] = useState(''); // the mic it plays into when live, the reason after an error
  const voiceRef = useRef<Voice | null>(null);
  const voiceOn = () => voiceRef.current != null && voice !== 'off' && voice !== 'error';
  const startVoice = (machine: string) => {
    const v: Voice = new Voice((s, info) => {
      if (voiceRef.current !== v) return; // an earlier talk still finishing
      vlog('state', s, info ?? '');
      setVoice(s); setVoiceInfo(info ?? '');
      if (s === 'live') { toast('🎤 live → ' + info); ptt.current.keysNow?.(); }
      if (s === 'error') { toast('🎤 ' + info); voiceRef.current = null; setLevel(0); endTalk(true); }
    }, l => setLevel(p => Math.abs(p - l) > 0.05 ? l : p));
    voiceRef.current = v;
    void v.start(machine);
  };
  // 🎤: a tap starts talking (mic stream + the program's talk keys: Space held for Claude Code, F5 for
  // agy), the next tap stops it (releases the keys, then the mic). Holding it does the same while held.
  // The keys start only once the mic is live, so the program records the virtual mic, not silence.
  const dictRef = useRef<GPTDictation | null>(null);
  const ptt = useRef({ timer: 0, holding: false, talking: false, release: null as null | (() => void), keysNow: null as null | (() => void), idle: 0, finishing: null as null | (() => void) });
  const beginTalk = () => {
    const p = ptt.current;
    p.finishing?.(); // the previous talk is still playing out its tail: end it now
    vlog('beginTalk: voice=', voice, 'hasVoice', !!voiceRef.current, 'cur', cur?.address, 'live', live, 'conn', !!att.current);
    clearTimeout(p.idle);
    p.talking = true;
    setPttOn(true);
    const mode = cur ? talkPresetFor(programOf(cur)) : '';
    if (mode === 'gpt') {
      const d = new GPTDictation(
        t => { if (xt.current) xt.current.paste(t); else att.current?.send(t); setLine(''); },
        (s, info) => { setVoice(s); setVoiceInfo(info ?? ''); if (s === 'off') setLevel(0); if (s === 'error') { toast('🎤 ' + info); dictRef.current = null; endTalk(true); } },
        t => setLine(t), l => setLevel(p => Math.abs(p - l) > 0.05 ? l : p));
      d.source = 'agents';
      dictRef.current = d; void d.start();
      return;
    }
    const target = cur, conn = att.current;
    p.keysNow = () => {
      p.keysNow = null;
      vlog('keysNow: talking', p.talking, 'release', !!p.release, 'target', !!target, 'live', live, 'conn', !!conn, 'preset', target && talkPresetFor(programOf(target)));
      if (p.talking && !p.release && target && live && conn) p.release = talkKeys(talkPresetFor(programOf(target)), s => conn.send(s), k => conn.hold(k));
    };
    if (voiceRef.current && voice === 'live') p.keysNow();
    else if (!voiceOn()) startVoice(cur ? machineOf(cur.address) : '');
  };
  const endTalk = (now = false) => {
    const p = ptt.current;
    vlog('endTalk now=', now, 'talking', p.talking);
    if (!p.talking) return;
    p.talking = false; p.keysNow = null;
    setPttOn(false);
    if (dictRef.current) { dictRef.current.stop(); dictRef.current = null; return; }
    const rel = p.release; p.release = null;
    if (now) { rel?.(); return; }
    const v = voiceRef.current;
    if (!v) { rel?.(); return; }
    // keep the talk key held until the server has played the last words into the mic, then let go;
    // the mic stream closes a moment later (the program stops recording on the key release)
    voiceRef.current = null; setVoice('off'); setLevel(0);
    let ended = false;
    const finish = () => {
      if (ended) return; ended = true;
      if (p.finishing === finish) p.finishing = null;
      rel?.();
      setTimeout(() => v.stop(), 1000);
    };
    p.finishing = finish;
    void v.finish().then(finish);
  };
  const micDown = (e: React.PointerEvent) => {
    vlog('down', e.pointerType, 'talking', ptt.current.talking);
    e.preventDefault();
    unlockAudio(); // in the gesture itself: iOS won't start audio from a timer
    try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* ignore */ }
    const p = ptt.current;
    clearTimeout(p.timer);
    if (p.talking) return; // a tap while talking: stop on release
    p.timer = window.setTimeout(() => { p.holding = true; beginTalk(); }, 300);
  };
  const micUp = () => {
    vlog('up holding', ptt.current.holding, 'talking', ptt.current.talking);
    unlockAudio();
    const p = ptt.current;
    clearTimeout(p.timer);
    if (p.holding) { p.holding = false; endTalk(); return; }
    if (p.talking) endTalk(); else beginTalk();
  };
  const micCancel = () => { vlog('cancel'); micCancel2(); };
  const micCancel2 = () => { const p = ptt.current; clearTimeout(p.timer); if (p.holding) { p.holding = false; endTalk(); } };
  const [pttOn, setPttOn] = useState(false);
  const micBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const b = micBtn.current; if (!b) return;
    const stop = (e: Event) => e.preventDefault();
    b.addEventListener('touchstart', stop, { passive: false });
    return () => b.removeEventListener('touchstart', stop);
  });
  useEffect(() => () => voiceRef.current?.stop(), []);
  const [, tick] = useState(0); // re-render each 30 s so "3m ago" stays current
  useEffect(() => { const t = setInterval(() => tick(n => n + 1), 30000); return () => clearInterval(t); }, []);

  // ---------- data: snapshot + events, batched into one render per frame ----------
  const pending = useRef<((m: Map<string, HTerminal>) => Map<string, HTerminal>)[]>([]);
  const flushT = useRef(0);
  const queue = useCallback((f: (m: Map<string, HTerminal>) => Map<string, HTerminal>) => {
    pending.current.push(f);
    if (flushT.current) return;
    flushT.current = window.setTimeout(() => {
      flushT.current = 0;
      const fs = pending.current; pending.current = [];
      setTerms(m => fs.reduce((acc, f) => f(acc), m));
    }, 100);
  }, []);
  const loadMachines = useCallback(() => machines().then(setMach, () => {}), []);
  useEffect(() => {
    const stop = follow({
      snapshot: ts => { queue(() => new Map(ts.map(t => [t.address, t]))); setDown(''); setLoaded(true); loadMachines(); },
      event: e => queue(m => applyEvent(m, e)),
      down: msg => { setDown(msg); setState({ herdr: null }); },
    });
    const t = setInterval(loadMachines, 20000);
    return () => { stop(); clearInterval(t); clearTimeout(flushT.current); flushT.current = 0; };
  }, [queue, loadMachines]);
  useEffect(() => { if (loaded && !down) setState({ herdr: summary(terms.values()) }); }, [terms, loaded, down]);

  // ---------- what is listed: machine → space → terminals ----------
  const groups = useMemo(() => {
    const out: { machine: string; spaces: { name: string; items: HTerminal[] }[] }[] = [{ machine: '', spaces: [] }];
    for (const m of mach) out.push({ machine: m.name, spaces: [] });
    for (const t of terms.values()) {
      if (t.state !== 'live' && !showAll) continue;
      const mn = machineOf(t.address);
      let g = out.find(x => x.machine === mn);
      if (!g) out.push(g = { machine: mn, spaces: [] });
      const [space] = whereOf(t);
      let s = g.spaces.find(x => x.name === space);
      if (!s) g.spaces.push(s = { name: space, items: [] });
      s.items.push(t);
    }
    for (const g of out) for (const s of g.spaces) s.items.sort((a, b) => RANK[statusOf(a)] - RANK[statusOf(b)] || +(a.state !== 'live') - +(b.state !== 'live') || a.created_ms - b.created_ms);
    return out;
  }, [terms, mach, showAll]);

  const cur = terms.get(sel);
  // nothing chosen yet (or it went away): the agent that most needs a look
  useEffect(() => {
    if (!loaded || (sel && terms.has(sel))) return;
    if (sel && sel === fresh.current.addr && Date.now() < fresh.current.until) return;
    const live = [...terms.values()].filter(t => t.state === 'live');
    const best = live.sort((a, b) => RANK[statusOf(a)] - RANK[statusOf(b)])[0];
    if (best) { replaceNext(); setSel(best.address); }
  }, [loaded, sel, terms]);
  useEffect(() => { if (sel) localStorage.setItem(SEL_KEY, sel); setTextView(null); }, [sel]);

  // ---------- the live terminal ----------
  const hostRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const xt = useRef<Terminal | null>(null);
  const att = useRef<Attachment | null>(null);
  const [conn, setConn] = useState<{ state: 'connecting' | 'live' | 'closed'; why?: string; final?: boolean }>({ state: 'connecting' });
  const [grid, setGrid] = useState({ cols: 120, rows: 40 });
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [gen, setGen] = useState(0); // bump to reattach
  const live = cur?.state === 'live';
  // the size this viewer last told herdr-core, kept equal to the terminal's so typing here doesn't resize it back
  const sent = useRef({ cols: 0, rows: 0 });
  const report = (cols: number, rows: number) => {
    if (sent.current.cols === cols && sent.current.rows === rows) return;
    sent.current = { cols, rows };
    att.current?.resize(cols, rows);
  };

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => {
      if (!visibleRef.current) return;
      if (el.clientWidth > 0 && el.clientHeight > 0) setBox({ w: el.clientWidth, h: el.clientHeight });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // font size: the whole grid fits the box, but stays readable (the box scrolls then)
  const fs = fitFont(box.w, box.h, grid.cols, grid.rows);
  useEffect(() => { const t = xt.current; if (t && Math.abs((t.options.fontSize ?? 0) - fs) > 0.05) t.options.fontSize = Math.floor(fs * 10) / 10; }, [fs]);

  useEffect(() => {
    if (!sel || !live || !hostRef.current) return;
    const wrap = wrapRef.current;
    const initSize = wrap && wrap.clientWidth > 0 && wrap.clientHeight > 0
      ? fitSize(wrap.clientWidth, wrap.clientHeight) : undefined;
    const term = new Terminal({
      fontFamily: FONT, fontSize: Math.floor(fs * 10) / 10, lineHeight: 1, scrollback: 5000, cursorBlink: false, allowProposedApi: false,
      theme: termTheme(),
      macOptionIsMeta: true, cols: initSize?.cols ?? cur?.cols ?? 120, rows: initSize?.rows ?? cur?.rows ?? 40,
    });
    term.open(hostRef.current);
    xt.current = term;
    const offTheme = onThemeChange(() => { term.options.theme = termTheme(); });
    setConn({ state: 'connecting' });
    let retry = 0, tries = 0;
    const connect = () => {
      const w = wrapRef.current;
      const reqSize = w && w.clientWidth > 0 && w.clientHeight > 0
        ? fitSize(w.clientWidth, w.clientHeight) : undefined;
      const a = new Attachment(sel, 1000, {
        attached: (cols, rows) => { tries = 0; sent.current = { cols, rows }; term.reset(); term.resize(cols, rows); setGrid({ cols, rows }); setConn({ state: 'live' }); },
        data: b => term.write(b),
        size: (cols, rows) => { term.resize(cols, rows); setGrid({ cols, rows }); report(cols, rows); },
        closed: (why, final) => {
          const again = !final && tries < 20;
          setConn({ state: 'closed', why, final: !again });
          term.write('\r\n\x1b[2m[' + why + ']\x1b[0m\r\n');
          if (again) { tries++; retry = window.setTimeout(connect, Math.min(1000 * tries, 5000)); }
        },
      }, reqSize);
      att.current = a;
    };
    connect();
    const d1 = term.onData(s => { claimRef.current(); att.current?.send(s); });
    const d2 = term.onBinary(s => att.current?.send(Uint8Array.from(s, c => c.charCodeAt(0) & 255)));
    const offTouch = attachTouchScroll(wrap ?? hostRef.current, hostRef.current, term);
    const offPin = wrap ? pinBottom(wrap, term) : () => {};
    if (!isMobileView() && viewRef.current === 'term') term.focus();
    return () => { offPin(); offTouch(); offTheme(); clearTimeout(retry); d1.dispose(); d2.dispose(); att.current?.close(); att.current = null; term.dispose(); xt.current = null; };
  }, [sel, live, gen]); // eslint-disable-line react-hooks/exhaustive-deps

  // Chat view lies over the terminal inside .hd-wrap: the box must not stay scrolled under it (that hid the chat's
  // bottom); back in Terminal view, show the bottom of the grid again
  const chatMode = view === 'chat' && !!cur && live && !down;
  useLayoutEffect(() => { const el = wrapRef.current; if (el) el.scrollTop = chatMode ? 0 : el.scrollHeight; }, [chatMode]);

  // The device in use owns the size: the terminal is fitted to this window on attach, when the window/viewport
  // changes size (rotation, phone keyboard, sidebar, desktop window), when the tab comes back to the front, and
  // on any click/tap/key here. Another device that takes over resizes it to itself; we follow (below) until used again.
  const claim = () => {
    if (!visibleRef.current) return;
    const el = wrapRef.current, t = xt.current;
    if (!el || !t || !att.current || !liveRef.current || el.clientWidth <= 0 || el.clientHeight <= 0) return;
    const { cols, rows } = fitSize(el.clientWidth, el.clientHeight);
    if (cols === sent.current.cols && rows === sent.current.rows) return;
    t.resize(cols, rows); report(cols, rows); setGrid({ cols, rows });
  };
  const claimRef = useRef(claim);
  claimRef.current = claim;
  const liveRef = useRef(false);
  liveRef.current = conn.state === 'live';
  // coming back from another parallel workspace: re-measure, claim size if needed, and return focus to xterm
  const wasVisible = useRef(visible);
  useEffect(() => {
    const prev = wasVisible.current;
    wasVisible.current = visible;
    if (!visible || prev) return;
    const el = wrapRef.current;
    if (el && el.clientWidth > 0 && el.clientHeight > 0) setBox({ w: el.clientWidth, h: el.clientHeight });
    const raf = requestAnimationFrame(() => {
      claimRef.current();
      if (!isMobileView() && !creating && !textView && viewRef.current === 'term') xt.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [visible]); // eslint-disable-line react-hooks/exhaustive-deps
  // window/viewport size changes, only for the window in use (a background desktop tab doesn't take it back)
  useEffect(() => {
    if (conn.state !== 'live' || box.w <= 0 || box.h <= 0) return;
    const t = window.setTimeout(() => {
      if (document.visibilityState === 'visible' && (isMobileView() || document.hasFocus())) claimRef.current();
    }, 150);
    return () => clearTimeout(t);
  }, [box.w, box.h, conn.state]);
  useEffect(() => { if (conn.state === 'live') claimRef.current(); }, [conn.state]);
  // coming back to this tab/app/window
  useEffect(() => {
    const on = () => { if (document.visibilityState === 'visible') window.setTimeout(() => claimRef.current(), 50); };
    window.addEventListener('focus', on);
    window.addEventListener('pageshow', on);
    document.addEventListener('visibilitychange', on);
    return () => { window.removeEventListener('focus', on); window.removeEventListener('pageshow', on); document.removeEventListener('visibilitychange', on); };
  }, []);

  // Herdr.app (or another viewer) resized it: follow, and keep our size the same so typing here doesn't resize it back.
  // Only react when cur's size actually changes for the same terminal, so stale pre-attach size doesn't undo mobile auto-fit.
  const curCols = cur?.cols, curRows = cur?.rows;
  const prevCur = useRef({ addr: '', cols: 0, rows: 0 });
  useEffect(() => {
    const prev = prevCur.current;
    prevCur.current = { addr: sel, cols: curCols ?? 0, rows: curRows ?? 0 };
    if (!curCols || !curRows || conn.state !== 'live') return;
    if (prev.addr !== sel || (prev.cols === curCols && prev.rows === curRows)) return;
    if (curCols !== grid.cols || curRows !== grid.rows) { xt.current?.resize(curCols, curRows); setGrid({ cols: curCols, rows: curRows }); }
    report(curCols, curRows);
  }, [sel, curCols, curRows, conn.state]); // eslint-disable-line react-hooks/exhaustive-deps

  // the 🎤 tooltip says what a tap does now, where the voice goes, and why it last failed
  const micTo = (cur && machineOf(cur.address)) || 'this Mac';
  const micId = cur ? talkPresetFor(programOf(cur)) : '';
  const micMode = TALK_PRESETS[micId] as (typeof TALK_PRESETS)[string] | undefined;
  const micTitle = voice === 'starting' ? 'Starting the microphone…'
    : pttOn || voice === 'live' ? 'Talking' + (voiceInfo ? ' → ' + voiceInfo : '') + ': tap to stop'
    : (voice === 'error' && voiceInfo ? 'Last try failed: ' + voiceInfo + '\n' : '')
      + 'Tap to talk, tap again to stop (or hold while talking) → ' + (micId === 'gpt' ? 'typed into the terminal' : micTo) + ' (' + (micMode ? micMode.title : 'mic only') + ')';

  // ---------- actions ----------
  const act = (method: string, params: object) => herdr(method, params).catch(errToast(method + ': '));
  const focusTerm = () => { if (!isMobileView() && viewRef.current === 'term') xt.current?.focus(); };
  const keys = (s: string) => { att.current?.send(s); focusTerm(); };
  const sendCmd = (s: string) => {
    att.current?.send(s);
    setTimeout(() => att.current?.send('\r'), 60);
    focusTerm();
  };
  const fit = () => {
    const el = wrapRef.current;
    if (!el || !cur) return;
    const { cols, rows } = fitSize(el.clientWidth, el.clientHeight);
    xt.current?.resize(cols, rows); report(cols, rows); setGrid({ cols, rows });
  };
  const onUse = () => claimRef.current();
  // the scrollback + screen as plain text (wrapped rows joined back into one line)
  const showText = () => {
    const b = xt.current?.buffer.active;
    if (!b) return;
    const out: string[] = [];
    for (let i = 0; i < b.length; i++) {
      const l = b.getLine(i);
      if (!l) continue;
      const s = l.translateToString(true);
      if (l.isWrapped && out.length) out[out.length - 1] += s; else out.push(s);
    }
    while (out.length && !out[out.length - 1].trim()) out.pop();
    setTextView(out.join('\n'));
  };
  const [shots, setShots] = useState<File[]>([]);
  const [shotDrag, setShotDrag] = useState(false);
  const [sendingShots, setSendingShots] = useState(false);
  const [sendReset, setSendReset] = useState(0); // bumped on send: stops 🗣 dictation so later words don't refill the box
  const shotInputRef = useRef<HTMLInputElement>(null);
  const acceptShots = (list: File[]) => addShots(list, setShots);
  const submitLine = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cur || sendingShots) return;
    setSendReset(n => n + 1); // stop 🗣 dictation now: what is in the box is what gets sent
    let payload = line;
    if (shots.length > 0) {
      setSendingShots(true);
      try {
        const paths = await uploadAgentShots(shots);
        payload = joinWithShots(line, paths);
        setShots([]);
      } catch (err) {
        errToast('Screenshot: ')(err);
        setSendingShots(false);
        return;
      }
      setSendingShots(false);
    }
    if (view === 'chat') noteSent(cur.address, payload); // shown as "Queued" in the chat until the agent has it
    // pasted as one block (bracketed paste when the program asked for it), then Enter
    if (payload) xt.current ? xt.current.paste(payload) : att.current?.send(payload);
    setTimeout(() => att.current?.send('\r'), payload ? 60 : 0);
    setLine('');
  };

  return (
    <div id="hd" className={(side ? '' : 'noside') + (pick ? ' pick' : '')}>
      <div className="hd-side">
        <div className="hd-sect"><span className="hd-sum">{summaryChips(terms)}</span>
          <span>
            <button type="button" className="hd-newbtn" title="New terminal: shell, agent or template" aria-label="New terminal" disabled={!!down} onClick={() => setCreating(true)}>+<span className="hd-vlabel"> New</span></button>
            <button type="button" className="hd-close" title="Close" aria-label="Close the list" onClick={() => setPick(false)}>✕</button>
          </span>
        </div>
        <div className="hd-list">
          {down && <div className="hd-empty hd-offline" role="status"><b>Not connected</b><span>Retrying every few seconds…</span></div>}
          {!down && !loaded && <div className="hd-skel" aria-label="Loading terminals…" role="status">{[0, 1, 2, 3, 4].map(i => <div key={i} className="hd-skel-row"><i /><i /></div>)}</div>}
          {!down && loaded && groups.map(g => {
            const m = mach.find(x => x.name === g.machine);
            if (g.machine && !g.spaces.length && !m) return null;
            return (
              <div key={'m:' + g.machine}>
                <div className="hd-mach">
                  <span>{g.machine ? g.machine : 'This Mac'}</span>
                  {m && m.state !== 'connected' && <span className="hd-mst" title={m.why ?? ''}>{m.state}</span>}
                </div>
                {!g.spaces.length && <div className="hd-empty">{g.machine ? 'No terminals' : 'No terminals. Open Herdr.app or press +.'}</div>}
                {g.spaces.map(s => (
                  <div key={s.name} className="hd-space">
                    <div className="hd-sname"><span>{s.name}</span>{spaceCounts(s.items)}
                      <SpaceAdd machine={g.machine} space={s.name} items={s.items} disabled={!!m && m.state !== 'connected'}
                        onCreated={a => chooseNew(a)} onMore={() => setCreating(s.items[0] ?? true)} />
                    </div>
                    {s.items.map(t => {
                      const st = statusOf(t), msg = msgOf(t);
                      return (
                        <div key={t.address} title={meta(t) + '\n' + t.address} className={'hd-row s-' + st + (t.address === sel ? ' on' : '') + (t.state !== 'live' ? ' fin' : '')}
                          role="button" tabIndex={0} aria-current={t.address === sel ? 'true' : undefined}
                          onClick={() => choose(t.address)} onKeyDown={e => {
                            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(t.address); return; }
                            const d = e.key === 'ArrowDown' || e.key === 'j' ? 1 : e.key === 'ArrowUp' || e.key === 'k' ? -1 : e.key === 'Home' ? -1e9 : e.key === 'End' ? 1e9 : 0;
                            if (!d || e.metaKey || e.ctrlKey || e.altKey) return;
                            const rows = Array.from(document.querySelectorAll<HTMLElement>('#hd .hd-row'));
                            const i = rows.indexOf(e.currentTarget);
                            const n = rows[Math.max(0, Math.min(rows.length - 1, i + d))];
                            if (n) { e.preventDefault(); n.focus(); n.scrollIntoView({ block: 'nearest' }); }
                          }}>
                          <Dot s={st} />
                          <span className="hd-l1"><span className="hd-name">{nameOf(t)}</span>{!sameName(nameOf(t), programOf(t)) && <span className="hd-prog">{programOf(t)}</span>}</span>
                          <span className="hd-ago">{ago(t.state === 'live' ? t.status_ms : t.finished_ms).replace(' ago', '')}</span>
                          <span className="hd-l3">{statusWord(t) && <b className={'hd-stw ' + (t.state !== 'live' ? 'fin' : st)}>{statusWord(t)}</b>}{msg || shortCwd(t.foreground?.cwd || t.cwd)}</span>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            );
          })}
        </div>
        <div className="hd-foot">
          <label className="hd-showfin" title="Also list terminals that have exited">
            <input type="checkbox" checked={showAll} onChange={e => setShowAll(e.target.checked)} />
            Show finished{countFinished(terms) ? ' (' + countFinished(terms) + ')' : ''}
          </label>
          <span title={'herdr-core · ' + summaryText(terms)}>herdr-core</span>
        </div>
      </div>

      <div className="hd-main" onPointerDownCapture={onUse} onKeyDownCapture={onUse} onFocusCapture={onUse}>
        <div className="hd-tabs">
          <button type="button" className="hd-sidebtn" title={side ? 'Hide the terminals list' : 'Show the terminals list'} aria-label={side ? 'Hide the terminals list' : 'Show the terminals list'} aria-pressed={side} onClick={() => setSide(v => !v)}>▤</button>
          <button type="button" className={'hd-cur' + (cur ? ' s-' + statusOf(cur) : '')} onClick={() => setPick(true)} title="Switch terminal">
            {cur ? (<>
              <span className="hd-crumb">{(machineOf(cur.address) ? machineOf(cur.address) + ' · ' : '') + whereOf(cur)[0]}</span>
              <span className="hd-cname"><Dot s={statusOf(cur)} /><b>{nameOf(cur)}</b><Pill t={cur} /></span>
            </>) : <span className="hd-cname"><b>{loaded ? 'Pick a terminal' : 'Loading…'}</b></span>}
            <span className="hd-caret" aria-hidden="true">▾</span>
            {othersBlocked(terms, sel) > 0 && <span className="hd-cbadge" title={othersBlocked(terms, sel) + ' other terminal(s) need you'}>{othersBlocked(terms, sel)}</span>}
          </button>
          {cur && (
            <div className="hd-title" title={label(cur) + ' · ' + meta(cur)}>
              <div className="hd-tl1"><Dot s={statusOf(cur)} /><b>{nameOf(cur)}</b><Pill t={cur} /></div>
              <div className="hd-tl2">{(machineOf(cur.address) ? machineOf(cur.address) + ' · ' : '') + whereOf(cur)[0] + ' · ' + meta(cur)}{msgOf(cur) ? ' — ' + msgOf(cur) : ''}</div>
            </div>
          )}
          <div className="hd-right">
            {cur && live && cur.labels?.['messenger.ephemeral'] === '1' && (
              <IconButton label="Ephemeral resumed chat (auto-stops when idle): keep it open"
                onClick={() => act('terminal.label', { terminal: cur.address, labels: { 'messenger.ephemeral': '0' } }).then(() => toast('Pinned: will stay open'))}>📌</IconButton>
            )}
            {conn.state === 'closed' && live && <IconButton label="Attach again" onClick={() => setGen(g => g + 1)}>⟳</IconButton>}
            {cur && live && <span className="hd-seg" role="group" aria-label="Show as">
              <button type="button" className={view === 'chat' ? 'on' : ''} aria-pressed={view === 'chat'} title="The agent's conversation as messages (from its session log)" onClick={() => setView('chat')}>💬<span className="hd-vlabel"> Chat</span></button>
              <button type="button" className={view === 'term' ? 'on' : ''} aria-pressed={view === 'term'} title="The live terminal" onClick={() => setView('term')}>⌨<span className="hd-vlabel"> Terminal</span></button>
            </span>}
            {cur && live && <IconButton label="Interrupt: Esc for an agent, ctrl+c for a shell" onClick={() => act('terminal.interrupt', { terminal: cur.address }).then(r => r && toast('interrupt: ' + (r as { outcome: string }).outcome))}>■</IconButton>}
            {cur && <IconButton label="More actions" aria-haspopup="menu" aria-expanded={!!more}
              onClick={e => { const r = e.currentTarget.getBoundingClientRect(); setMore(more ? null : { x: r.right - 230, y: r.bottom + 4 }); }}>⋯</IconButton>}
          </div>
        </div>
        {more && cur && (
          <Menu at={more} onClose={() => setMore(null)} label="Terminal actions">
            {live && view === 'term' && <MenuItem onSelect={() => { setMore(null); showText(); }}>⎘  Select / copy text</MenuItem>}
            {live && view === 'term' && <MenuItem onSelect={() => { setMore(null); fit(); }} title="Also resizes it in Herdr.app">⤢  Fit to this window</MenuItem>}
            <MenuItem onSelect={() => { setMore(null); setCreating(cur); }}>+  New terminal here…</MenuItem>
            {live && cur.status?.app && <MenuItem onSelect={() => { setMore(null); openAttachTask({ terminal: cur.address, label: label(cur), title: cur.title || undefined, task: Number(cur.labels?.task) || undefined }); }}
              title="Record this agent chat on a task (or a new one), so Projects shows it there">📌  {cur.labels?.task ? 'Move to another task… (now #' + cur.labels.task + ')' : 'Attach to task…'}</MenuItem>}
            {live && <MenuItem danger onSelect={() => { setMore(null); const t = cur; confirmDialog({ title: 'End ' + label(t) + '?', body: 'Stops ' + programOf(t) + ' and closes its terminal. Unsaved work in it is lost.', ok: 'End it', danger: true }).then(ok => { if (ok) act('terminal.kill', { terminal: t.address }); }); }}>✕  End terminal…</MenuItem>}
            {!live && <MenuItem danger onSelect={() => { setMore(null); act('terminal.rm', { terminal: cur.address }).then(() => setSel('')); }}>🗑  Remove from the list</MenuItem>}
          </Menu>
        )}

        <div className={'hd-wrap' + (chatMode ? ' hd-chatmode' : '')} ref={wrapRef}>
          {down ? (
            <div className="hd-down">
              <div>herdr-core is not running on this Mac</div>
              <div>Open <code>Herdr.app</code>, or run <code>hc server start</code>.</div>
              <div>This page reconnects by itself once it runs.</div>
            </div>
          ) : !cur ? (
            <div className="hd-down">
              {!loaded ? <div>Loading…</div> : countLive(terms) ? (<>
                <div>Pick a terminal</div>
                <div className="hd-pickbtns">{(!side || isMobileView()) && <button type="button" onClick={() => { setSide(true); setPick(true); }}>Show terminals</button>}<button type="button" onClick={() => setCreating(true)}>+ New terminal</button></div>
              </>) : (<>
                <div>No terminals running</div>
                <div>Start a shell or an agent here or on a machine.</div>
                <div className="hd-pickbtns"><button type="button" className="primary" onClick={() => setCreating(true)}>+ New terminal</button></div>
              </>)}
            </div>
          ) : !live ? (
            <FinishedView t={cur} />
          ) : (
            <div className="hd-term" ref={hostRef} />
          )}
          {cur && live && conn.state === 'connecting' && <div className="hd-conn" role="status">attaching…</div>}
          {cur && live && conn.state === 'closed' && <div className="hd-conn hd-conn-closed" role="status">{conn.final ? <>{conn.why || 'disconnected'} · <button type="button" onClick={() => setGen(g => g + 1)}>attach again</button></> : (conn.why || 'disconnected') + ' · reconnecting…'}</div>}
          {view === 'chat' && cur && live && !down && <AgentChat t={cur} visible={visible} onKeys={s => att.current?.send(s)} />}
          {textView != null && <TextView text={textView} onClose={() => setTextView(null)} />}
        </div>
        {view === 'term' && cur && live && !down && <AgentStatusBar t={cur} visible={visible} />}

        {shots.length > 0 && !down && cur && (
          <div className="hd-shots">
            <ShotStrip files={shots} onRemove={i => setShots(fs => fs.filter((_, j) => j !== i))} onClear={() => setShots([])} />
          </div>
        )}
        <form className={'hd-input' + (down || !cur ? ' hd-input-off' : '') + (shotDrag ? ' drag' : '')} onSubmit={e => void submitLine(e)} aria-hidden={down || !cur ? true : undefined}
          onPaste={e => { const fs = clipboardShots(e); if (fs.length) { e.preventDefault(); acceptShots(fs); } }}
          onDragOver={e => { if (live && e.dataTransfer.types.includes('Files')) { e.preventDefault(); setShotDrag(true); } }}
          onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setShotDrag(false); }}
          onDrop={e => { setShotDrag(false); const fs = [...e.dataTransfer.files]; if (live && fs.length) { e.preventDefault(); acceptShots(fs); } }}>
          <button type="button" ref={micBtn} className={'hd-mic ' + voice + (pttOn ? ' ptt' : '')}
            title={micTitle} aria-label={pttOn ? 'Stop talking' : 'Talk'} aria-pressed={pttOn}
            onPointerDown={micDown} onPointerUp={micUp} onPointerCancel={micCancel} onContextMenu={e => e.preventDefault()}
            onClick={e => { if (e.detail !== 0) return; /* keyboard (Enter/Space) or screen reader: toggle */ unlockAudio(); if (ptt.current.talking) endTalk(); else beginTalk(); }}
            style={voice === 'live' ? { boxShadow: '0 0 0 ' + Math.round(2 + level * 10) + 'px rgba(229,57,53,.35)' } : undefined}>{voice === 'starting' ? '…' : '🎤'}</button>
          {cur && <select className="hd-talk" value={talkPresetFor(programOf(cur))} title={'What 🎤 sends to ' + programOf(cur) + ' while talking'} aria-label={'Voice mode for ' + programOf(cur)}
            onChange={e => { setTalkPreset(programOf(cur), e.target.value); tick(n => n + 1); }}>
            {Object.entries(TALK_PRESETS).map(([id, p]) => <option key={id} value={id} title={p.title}>{p.label}</option>)}
          </select>}
          {([['Esc', 'Esc', '\x1b'], ['Tab', 'Tab', '\t'], ['↑', 'Up', '\x1b[A'], ['↓', 'Down', '\x1b[B'], ['^C', 'Ctrl+C', '\x03']] as const).map(([l, tip, s]) => (
            <button key={tip} type="button" title={tip} className={'hd-qk' + (l === '↑' || l === '↓' ? ' hd-arrow' : '')} disabled={!live} onClick={() => keys(s)}>{l}</button>
          ))}
          <button type="button" title="Send /new (a fresh conversation)" className="hd-qk hd-qnew" disabled={!live} onClick={() => sendCmd('/new')}>/new</button>
          {view === 'chat' ? (
            <textarea ref={lineRef} value={line} rows={1} onChange={e => setLine(e.target.value)} disabled={!live || sendingShots} enterKeyHint={isTouch.matches ? 'enter' : 'send'}
              aria-label="A message to send to the agent" placeholder={live ? 'Message ' + (cur ? label(cur) : '') : cur ? 'This terminal has finished' : 'No terminal selected'}
              title={isTouch.matches ? undefined : 'Enter sends, Shift+Enter: new line · paste/drop a screenshot'}
              onKeyDown={e => {
                if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.nativeEvent.isComposing || isTouch.matches) return;
                e.preventDefault(); e.currentTarget.form?.requestSubmit();
              }} />
          ) : <input ref={lineRef} value={line} onChange={e => setLine(e.target.value)} disabled={!live || sendingShots} enterKeyHint="send" aria-label="A line to send to the terminal" placeholder={live ? 'A line for ' + (cur ? label(cur) : '') + ', Enter sends it' : cur ? 'This terminal has finished' : 'No terminal selected'} autoCapitalize="off" autoCorrect="off" spellCheck={false} />}
          <input ref={shotInputRef} type="file" accept={SHOT_ACCEPT} multiple style={{ display: 'none' }}
            onChange={e => { const fs = [...(e.target.files || [])]; e.target.value = ''; if (fs.length) acceptShots(fs); }} />
          <button type="button" className="pj-attach" disabled={!live || sendingShots} title="Attach screenshot (or paste / drop)" aria-label="Attach screenshot"
            onClick={() => shotInputRef.current?.click()}>📎</button>
          <DictateButton value={line} onText={setLine} source="agents" field={lineRef} disabled={!live || sendingShots} resetKey={sendReset} />
          <button type="submit" className="primary" disabled={!live || sendingShots} title="Send the line, then Enter" aria-label="Send" onMouseDown={e => e.preventDefault()}>{sendingShots ? '…' : '↵'}</button>
        </form>
      </div>

      {creating && <NewTerminal visible={visible} machines={mach} from={creating === true ? cur : creating} onClose={() => setCreating(false)} onCreated={a => { setCreating(false); chooseNew(a); }} />}
    </div>
  );
}

/** The terminal's text in a plain <pre>: the browser's own selection works here (long-press on phones). */
function TextView({ text, onClose }: { text: string; onClose: () => void }) {
  const ref = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => { const el = ref.current; if (el) el.scrollTop = el.scrollHeight; }, [text]);
  const copyAll = async () => {
    try { await navigator.clipboard.writeText(text); toast('Copied'); return; } catch { /* http: no clipboard API */ }
    const el = ref.current, s = getSelection();
    if (!el || !s) return;
    const r = document.createRange(); r.selectNodeContents(el); s.removeAllRanges(); s.addRange(r);
    toast('Selected: use the browser\'s Copy');
  };
  return (
    <div className="hd-text">
      <div className="hd-text-bar">
        <span>Long-press to select</span>
        <button type="button" onClick={copyAll}>Copy all</button>
        <button type="button" className="primary" onClick={onClose}>Done</button>
      </div>
      <pre ref={ref}>{text}</pre>
    </div>
  );
}

function FinishedView({ t }: { t: HTerminal }) {
  const [text, setText] = useState('');
  useEffect(() => { herdr<{ text: string }>('terminal.read', { terminal: t.address, lines: 500 }).then(r => setText(r.text), e => setText(String(e instanceof HerdrError ? e.message : e))); }, [t.address]);
  return <pre className="hd-fin">{'[' + (t.reason ?? 'finished') + (t.exit_code != null ? ', exit ' + t.exit_code : '') + ']\n\n' + text}</pre>;
}

const CLAUDE_BROWSER_CMD = 'claude --chrome';
const PROGRAMS: [string, string][] = [['', 'Shell'], ['claude', 'Claude Code'], ['codex', 'Codex'], ['agy', 'Antigravity']];
const SPACE_PROGRAMS: [string, string][] = [['claude', 'Claude Code'], [CLAUDE_BROWSER_CMD, 'Claude Code (Browser)'], ['codex', 'Codex'], ['agy', 'Antigravity'], ['', 'Shell']];

/** The space's folder: the most common start folder of its terminals. */
function spaceCwd(items: HTerminal[]) {
  const n = new Map<string, number>();
  for (const t of items) { const c = t.cwd || t.foreground?.cwd; if (c) n.set(c, (n.get(c) ?? 0) + 1); }
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
}

/** + on a space's header: one tap on a program starts it right there (same machine, the space's folder). */
function SpaceAdd({ machine, space, items, disabled, onCreated, onMore }: { machine: string; space: string; items: HTerminal[]; disabled?: boolean; onCreated: (address: string) => void; onMore: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); } };
    window.addEventListener('pointerdown', away, true);
    window.addEventListener('keydown', k, true);
    return () => { window.removeEventListener('pointerdown', away, true); window.removeEventListener('keydown', k, true); };
  }, [open]);
  const cwd = spaceCwd(items);
  const start = async (prog: string, name: string) => {
    if (busy) return;
    setBusy(true);
    const p: Record<string, unknown> = { labels: { messenger: '1', where: space + ' / ' + name }, no_parent: true, outlive_parent: true };
    if (machine) p.on = machine;
    if (cwd) p.cwd = cwd;
    if (prog) p.line = prog;
    try {
      const r = await herdr<{ address: string }>('terminal.run', p);
      setOpen(false);
      onCreated(machine && !r.address.includes('/') ? machine + '/' + r.address : r.address);
    } catch (err) { errToast('run: ')(err); }
    setBusy(false);
  };
  return (
    <span className="hd-sadd" ref={ref} onClick={e => e.stopPropagation()}>
      <button type="button" title={'New terminal in ' + space + (cwd ? ' (' + shortCwd(cwd) + ')' : '')} aria-label={'New terminal in ' + space}
        aria-expanded={open} disabled={disabled} onClick={() => setOpen(v => !v)}>+</button>
      {open && (
        <div className="hd-smenu" role="menu">
          {SPACE_PROGRAMS.map(([v, l]) => (
            <button key={l} type="button" role="menuitem" disabled={busy} onClick={() => start(v, v ? l : 'shell')}>{l}</button>
          ))}
          <button type="button" role="menuitem" className="hd-smore" onClick={() => { setOpen(false); onMore(); }}>More…</button>
        </div>
      )}
    </span>
  );
}

/** + : start a shell, an agent or a template on this Mac or an added machine (terminal.run). */
function NewTerminal({ visible, machines, from, onClose, onCreated }: { visible: boolean; machines: HMachine[]; from?: HTerminal; onClose: () => void; onCreated: (address: string) => void }) {
  const [tpl, setTpl] = useState<HTemplate[]>([]);
  const fromM = from ? machineOf(from.address) : '';
  const [on, setOn] = useState(fromM);
  const [prog, setProg] = useState('claude');
  const [chrome, setChrome] = useState(() => localStorage.getItem('projects.chrome') === '1');
  const [cwd, setCwd] = useState(from?.foreground?.cwd || from?.cwd || '');
  const [task, setTask] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { templates().then(setTpl, () => {}); }, []);
  useEffect(() => { // Esc cancels
    if (!visible) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, [visible, onClose]);
  const isTpl = prog.startsWith('tpl:');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    const p: Record<string, unknown> = { labels: { messenger: '1' }, no_parent: true, outlive_parent: true };
    if (on) p.on = on;
    if (cwd.trim()) p.cwd = cwd.trim();
    if (isTpl) p.argv = [prog.slice(4), ...(task.trim() ? [task.trim()] : [])];
    else if (prog) {
      const cmd = prog === 'claude' && chrome ? CLAUDE_BROWSER_CMD : prog;
      p.line = cmd + (task.trim() ? ' ' + shq(task.trim()) : '');
    }
    try {
      const r = await herdr<{ address: string; first_message?: { sent: boolean; reason?: string } | null }>('terminal.run', p);
      if (r.first_message && !r.first_message.sent) toast('The task was not sent: ' + (r.first_message.reason ?? '?'));
      onCreated(on && !r.address.includes('/') ? on + '/' + r.address : r.address);
    } catch (err) { errToast('run: ')(err); setBusy(false); }
  };
  return (
    <div className="hd-help" onClick={onClose}>
      <form className="hd-card hd-new" onClick={e => e.stopPropagation()} onSubmit={submit}>
        <h3>New terminal</h3>
        {(machines.length > 0 || fromM) && <label>Machine
          <select value={on} onChange={e => { setOn(e.target.value); if (e.target.value !== fromM) setCwd(''); }}>
            <option value="">This Mac</option>
            {machines.map(m => <option key={m.name} value={m.name} disabled={m.state !== 'connected'}>{m.name}{m.state !== 'connected' ? ' (' + m.state + ')' : ''}</option>)}
          </select>
        </label>}
        <label>Program
          <select value={prog} onChange={e => setProg(e.target.value)} autoFocus={!isMobileView()}>
            {PROGRAMS.map(([v, l]) => <option key={v} value={v}>{l}{v ? ' (' + v + ')' : ''}</option>)}
            {tpl.filter(t => !t.error).map(t => <option key={t.name} value={'tpl:' + t.name}>Template: {t.name} — {t.description}</option>)}
          </select>
        </label>
        {prog === 'claude' && (
          <label>Browser
            <select value={chrome ? 'chrome' : 'code'} onChange={e => {
              const c = e.target.value === 'chrome';
              setChrome(c);
              localStorage.setItem('projects.chrome', c ? '1' : '');
            }}>
              <option value="code">No browser (default)</option>
              <option value="chrome">With browser (--chrome)</option>
            </select>
          </label>
        )}
        <label>Folder
          <input value={cwd} onChange={e => setCwd(e.target.value)} placeholder="home" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
        </label>
        {prog !== '' && (
          <label>Task (optional, the first message)
            <textarea value={task} onChange={e => setTask(e.target.value)} rows={3} placeholder="⌘/Ctrl+Enter starts it"
              onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
          </label>
        )}
        <div className="hd-btns">
          <button type="button" onClick={onClose}>Cancel</button>
          <button type="submit" className="primary" disabled={busy}>{busy ? 'Starting…' : 'Start'}</button>
        </div>
      </form>
    </div>
  );
}

function Dot({ s }: { s: AgentStatus }) { return <span className={'hd-dot ' + s} />; }
const RANK: Record<AgentStatus, number> = { blocked: 0, error: 0, working: 1, done: 2, idle: 3, unknown: 4 };
const STATUS_LABEL: Record<AgentStatus, string> = { working: 'Working', blocked: 'Needs you', error: 'Error', done: 'Done', idle: 'Idle', unknown: '' };
/** The status as a coloured word: Working / Needs you / Done / Idle; a shell shows its program, a finished one "Finished". */
function Pill({ t }: { t: HTerminal }) {
  const st = statusOf(t);
  const txt = t.state !== 'live' ? 'Finished' : STATUS_LABEL[st] || programOf(t);
  return <span className={'hd-pill ' + (t.state !== 'live' ? 'fin' : st)}>{txt}</span>;
}
const ago = (ms?: number | null) => {
  if (!ms) return '';
  const s = Math.max(0, (Date.now() - ms) / 1000);
  return s < 60 ? 'now' : s < 3600 ? Math.floor(s / 60) + 'm ago' : s < 86400 ? Math.floor(s / 3600) + 'h ago' : Math.floor(s / 86400) + 'd ago';
};
/** Second line: program · folder · since when. */
function meta(t: HTerminal) {
  if (t.state !== 'live') return 'finished' + (t.exit_code != null ? ' · exit ' + t.exit_code : '') + (t.finished_ms ? ' · ' + ago(t.finished_ms) : '');
  const when = ago(t.status_ms);
  return [programOf(t), shortCwd(t.foreground?.cwd || t.cwd), when].filter(Boolean).join(' · ');
}
/** What it says it is doing (its status message, else the terminal title). */
const msgOf = (t: HTerminal) => (t.state === 'live' ? (t.status?.msg || t.title || '').replace(/\s+/g, ' ').trim() : '');
function spaceCounts(items: HTerminal[]) {
  const n = { working: 0, blocked: 0 };
  for (const t of items) { const s = statusOf(t); if (s === 'working') n.working++; else if (s === 'blocked' || s === 'error') n.blocked++; }
  return (
    <span className="hd-scount" title={n.blocked + ' need you · ' + n.working + ' working · ' + items.length + ' terminals'}>
      {n.blocked > 0 && <span className="hd-pill blocked">{n.blocked}</span>}
      <span className="hd-total">{items.length}</span>
    </span>
  );
}
function summaryChips(ts: Map<string, HTerminal>) {
  const s = summary(ts.values());
  return (<>
    <span>{s.agents} agent{s.agents === 1 ? '' : 's'}</span>
    {s.blocked > 0 && <span className="hd-pill blocked">{s.blocked} need you</span>}
    {s.working > 0 && <span className="hd-pill working">{s.working} working</span>}
  </>);
}
const countFinished = (ts: Map<string, HTerminal>) => { let n = 0; for (const t of ts.values()) if (t.state !== 'live') n++; return n; };
const othersBlocked = (ts: Map<string, HTerminal>, sel: string) => { let n = 0; for (const t of ts.values()) { const s = statusOf(t); if (t.address !== sel && (s === 'blocked' || s === 'error')) n++; } return n; };
/** The terminal's name: its Herdr.app tab, else what runs in it. */
const nameOf = (t: HTerminal) => whereOf(t)[1] || programOf(t);
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
/** Whether the name already says what runs ("Claude Code" / claude-code). */
const sameName = (name: string, prog: string) => { const a = norm(name), b = norm(prog); return !b || a.includes(b) || b.includes(a); };
/** The status as one word for the list: Working / Needs you / Done / Idle / Finished; '' for a plain shell. */
const statusWord = (t: HTerminal) => t.state !== 'live' ? 'Finished' + (t.exit_code ? ' (exit ' + t.exit_code + ')' : '') : STATUS_LABEL[statusOf(t)];
const countLive = (ts: Map<string, HTerminal>) => { let n = 0; for (const t of ts.values()) if (t.state === 'live') n++; return n; };
const label = (t: HTerminal) => { const [sp, tab] = whereOf(t); return (machineOf(t.address) ? machineOf(t.address) + ' · ' : '') + sp + (tab ? ' › ' + tab : ''); };
const shortCwd = (p?: string | null) => (p ?? '').replace(/^\/(Users|home)\/[^/]+/, '~');
function summaryText(ts: Map<string, HTerminal>) {
  const s = summary(ts.values());
  return s.agents + ' agent' + (s.agents === 1 ? '' : 's') + (s.working ? ' · ' + s.working + ' working' : '') + (s.blocked ? ' · ' + s.blocked + ' need you' : '');
}


