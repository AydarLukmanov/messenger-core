import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { jumpTo } from './Activity';
import { api } from '../core/api';
import { isEditable } from '../phone/keyboard';
import { go, goAgentSession, pathOf } from '../core/router';
import { showSettings } from '../core/lazy';
import { showHelp } from '../settings/HelpGuide';
import { SHORTCUTS } from '../settings/help';
import { getState, select, setState, switchMode, useStore } from '../core/store';
import { track } from '../core/trackNavigation';
import type { Network, Place } from '../core/types';
import { isMailNet, netLetter, netName } from '../core/nets';
import { pluginViews } from '../core/plugins';
import { acctName, hue, isTouch, shortTime } from '../core/util';
import './goto.css';
import { onEscape } from '../core/escLayers';

// Go to… (Cmd/Ctrl+K, or the ⤳ button): one box to jump anywhere. Empty, it lists where you were
// recently (from the interaction log, newest first, so Enter returns to the previous place) and the map
// of the app: views, folders, accounts, actions. Typing searches all of that plus every chat.
// "?" anywhere (outside a text box) shows the keyboard shortcuts in it.

interface Entry { key: string; label: string; sub?: string; icon?: string; dot?: string; group?: string; net?: Network; color?: string; run: () => void; keep?: boolean }

let openJump: (v: boolean) => void = () => {};
let openHelp: () => void = () => {};
export const showJump = () => openJump(true);
export const showShortcuts = () => openHelp();

const norm = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
const MOD = navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl+';

/** The text with the query's words marked (matching ignores case and accents, like the search). */
function marked(text: string, words: string[]): ReactNode {
  if (!words.length) return text;
  // normalized string + the original index of each of its characters
  let n = '';
  const at: number[] = [];
  for (let i = 0; i < text.length; i++) { const c = norm(text[i]); n += c; for (let j = 0; j < c.length; j++) at.push(i); }
  const on = new Array<boolean>(text.length).fill(false);
  for (const w of words) {
    const p = n.indexOf(w);
    if (p >= 0) for (let k = p; k < p + w.length; k++) on[at[k]] = true;
  }
  const out: ReactNode[] = [];
  let i = 0;
  while (i < text.length) {
    let j = i;
    while (j < text.length && on[j] === on[i]) j++;
    out.push(on[i] ? <mark key={i}>{text.slice(i, j)}</mark> : text.slice(i, j));
    i = j;
  }
  return out;
}

// how well a label matches: 0 starts with the query, 1 every word starts a word, 2 every word is inside, 3 only the subtitle matched
function score(label: string, t: string, words: string[]) {
  const n = norm(label);
  if (n.startsWith(t)) return 0;
  if (words.every(w => new RegExp('(^|[^\\p{L}\\p{N}])' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'u').test(n))) return 1;
  return words.every(w => n.includes(w)) ? 2 : 3;
}

// the same marks as the left nav: coloured shapes for workspaces, glyphs for the rest
const DOT: Record<string, string> = { chats: 'all', agents: 'herdr', projects: 'proj', drive: 'drive', stream: 'stream', activity: 'act' };
const GLYPH: Record<string, string> = { meds: 'pill', usage: '◴', dictations: '🗣', outgoing: '⇪', x: '𝕏' };
const PILL = (
  <svg width="14" height="14" viewBox="0 0 16 16"><g transform="rotate(-45 8 8)" stroke="currentColor" strokeWidth="1.5"><rect x="1" y="4.5" width="14" height="7" rx="3.5" fill="none" /><path d="M8 4.5v7" /></g></svg>
);

// the list lives in help.ts (one source with the Guide)

export function Jump() {
  const [open, setOpen] = useState(false);
  const [help, setHelp] = useState(false);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const [places, setPlaces] = useState<Place[] | null>(null);
  const input = useRef<HTMLInputElement>(null), listEl = useRef<HTMLDivElement>(null), before = useRef<Element | null>(null);
  const chats = useStore(s => s.chats), accounts = useStore(s => s.accounts);
  openJump = setOpen;
  openHelp = () => { setOpen(true); setHelp(true); };
  // on top of other layers (dialogs, select mode): its own box handles Esc (help, then close), so let the key through
  useEffect(() => (open ? onEscape(() => false) : undefined), [open]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inTerm = !!target?.closest?.('.xterm');
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        // let a terminal in the Agents view keep Ctrl+K (kill line); Cmd+K always opens
        if (e.ctrlKey && !e.metaKey && inTerm) return;
        e.preventDefault();
        setHelp(false);
        setOpen(o => !o);
        return;
      }
      // "?" shows the shortcuts ("/" for the search is App.tsx's)
      if (e.metaKey || e.ctrlKey || e.altKey || inTerm || e.defaultPrevented || isEditable(target) || document.getElementById('jump') || getState().dialog) return;
      if (e.key === '?') {
        e.preventDefault();
        openHelp();
      }
    };
    addEventListener('keydown', key, true);
    return () => removeEventListener('keydown', key, true);
  }, []);
  useEffect(() => {
    if (!open) {
      // give the keyboard focus back to where it was (not on a phone: that would pop up its keyboard)
      const b = before.current as HTMLElement | null;
      before.current = null;
      if (b?.isConnected && !isTouch.matches && document.activeElement === document.body) b.focus?.({ preventScroll: true });
      return;
    }
    before.current = document.activeElement;
    setQ(''); setSel(0);
    track('jump.open');
    api<Place[]>('/api/places?limit=15').then(setPlaces, () => setPlaces([]));
    setTimeout(() => input.current?.focus(), 0);
  }, [open]);

  const t = norm(q.trim()), words = t ? t.split(/\s+/) : [];
  const entries = useMemo(() => {
    const here = pathOf(getState());
    const recent: Entry[] = (places || []).map(p => ({
      key: 'r ' + p.path,
      label: p.chatName || (p.title || p.path).replace(/^Agent /, ''),
      sub: (p.path === here ? 'here · ' : '') + shortTime(p.last / 1000) + (p.actions ? ' · ' + p.actions + (p.actions === 1 ? ' action' : ' actions') : ''),
      dot: p.network ? undefined : DOT[p.kind], icon: p.network || DOT[p.kind] ? undefined : GLYPH[p.kind] || '·', group: 'Recent',
      net: p.network, color: p.chatId ? `hsl(${hue(p.chatId)} 55% var(--cn-l))` : undefined,
      run: () => (p.chatId && p.path.startsWith('/chat/')
        ? jumpTo({ chatId: p.chatId, chatName: p.chatName, network: p.network })
        : p.sessionId && p.agent
          ? goAgentSession({ agent: p.agent, sessionId: p.sessionId, cwd: p.cwd, machine: p.machine, terminal: p.terminal, where: (p.title || '').replace(/^Agent /, '') || undefined, lastTs: p.last })
          : go(p.path)),
    }));
    const view = (label: string, icon: string, run: () => void, sub = 'view'): Entry => ({ key: 'm ' + label, label, icon, sub, run, group: 'Places' });
    const ws = (label: string, kind: string, run: () => void, sub = 'workspace'): Entry => ({ ...view(label, GLYPH[kind] || '·', run, sub), dot: DOT[kind] });
    const folder = (f: 'all' | 'unread' | 'archived', label: string) => view(label, '☰', () => { select('', '', f); setState({ mode: 'chats', open: null }); }, 'folder');
    const map: Entry[] = [
      ws('Messages', 'chats', () => switchMode('chats')),
      ws('Agents', 'agents', () => switchMode('agents')),
      ws('Projects', 'projects', () => switchMode('projects')),
      ws('Stream', 'stream', () => switchMode('stream')),
      ws('Activity', 'activity', () => switchMode('activity')),
      ws('Subscriptions', 'usage', () => switchMode('usage'), 'usage, credits, image and video generation, storage and agent quotas'),
      ws('Meds', 'meds', () => switchMode('meds'), 'medication tracker'),
      ws('Dictations', 'dictations', () => switchMode('dictations'), 'saved dictations: copy a text again'),
      ws('Outgoing', 'outgoing', () => switchMode('outgoing'), 'messages agents wrote, waiting for your approval'),
      ...pluginViews().map(pv => ws(pv.label, pv.id, () => switchMode(pv.id), pv.goToHint || 'workspace')),
      folder('all', 'All chats'), folder('unread', 'Unread'), folder('archived', 'Archived'),
      ...accounts.map(a => ({
        key: 'a ' + a.id, group: 'Places', label: acctName(accounts, a) || netName(a.network), sub: netName(a.network) + ' account · ' + a.state, net: a.network,
        run: () => { select(a.network, a.id, 'all'); setState({ mode: 'chats', open: null }); },
      })),
      view('Add account…', '+', () => setState({ dialog: { kind: 'add' } }), 'action'),
      view('Settings', '⚙', () => showSettings(), 'theme, text size, send key, notifications, start view'),
      view('Chat projects', '⚙', () => showSettings('chatprojects'), 'settings: which chats belong to which project'),
      { ...view('Keyboard shortcuts', '⌨', () => setHelp(true), 'help · ?'), keep: true },
      view('Help: guide and tips', '?', () => showHelp(), 'help · how things work, per-network limits'),
    ];
    if (!t) {
      // Enter goes back to where you were before this place; the same name twice (several sessions of one agent) shows once, newest
      const names = new Set<string>();
      const back = recent.filter(e => e.key !== 'r ' + here && !names.has(e.label) && !!names.add(e.label));
      return { list: [...back, ...map], recentN: back.length };
    }
    const hit = (s: string) => { const n = norm(s); return words.every(w => n.includes(w)); };
    const seen = new Set<string>();
    const out: Entry[] = [];
    // the subtitle (e.g. Settings' "text size") only counts from 3 letters on, so short queries don't pull in unrelated places
    for (const e of [...recent, ...map]) if (hit(e.label + (t.length >= 3 ? ' ' + (e.sub || '') : ''))) { out.push(e); if (e.key.startsWith('r /chat/')) seen.add(e.key.slice(8)); }
    const cs = chats.filter(c => !seen.has(c.id) && hit(c.name || c.id)).sort((a, b) => b.lastTs - a.lastTs).slice(0, 50);
    for (const c of cs) out.push({
      key: 'c ' + c.id, group: 'Chats', label: c.name || c.id, net: c.network, color: `hsl(${hue(c.id)} 55% var(--cn-l))`,
      sub: shortTime(c.lastTs) + (c.unread ? ' · ' + c.unread + ' unread' : '') + (c.archived ? ' · archived' : ''),
      run: () => jumpTo({ chatId: c.id }),
    });
    // grouped: Best matches (a name starting with / words starting with what you typed), then Recent, Places, Chats.
    // Within a group: better match first, then chats you can talk in (not mail threads), then newest.
    const sc = new Map(out.map(e => [e.key, score(e.label, t, words)]));
    const mail = (e: Entry) => (isMailNet(accounts, e.net) ? 1 : 0);
    // a name starting with it, or (not for mail threads, whose subjects flood this) every word starting a word
    for (const e of out) if (sc.get(e.key)! === 0 || (sc.get(e.key)! === 1 && !mail(e))) e.group = 'Best matches';
      else if (sc.get(e.key)! === 3) e.group = 'Other matches'; // matched only through the subtitle: below chats named like it
    const G = ['Best matches', 'Recent', 'Places', 'Chats', 'Other matches'];
    const idx = new Map(out.map((e, i) => [e.key, i]));
    out.sort((a, b) => G.indexOf(a.group!) - G.indexOf(b.group!) || sc.get(a.key)! - sc.get(b.key)! || mail(a) - mail(b) || idx.get(a.key)! - idx.get(b.key)!);
    return { list: out, recentN: -1 };
  }, [t, places, chats, accounts, open]);

  const { list, recentN } = entries;
  const cur = Math.max(0, Math.min(sel, list.length - 1));
  useEffect(() => { listEl.current?.querySelector('.jr.on')?.scrollIntoView({ block: 'nearest' }); }, [cur, help]);
  if (!open) return null;
  const close = () => { setOpen(false); setHelp(false); };
  const pick = (e?: Entry) => {
    if (!e) return;
    if (e.keep) { e.run(); return; }
    close(); setState({ navOpen: false }); track('jump.go', { data: { to: e.label } }); e.run();
  };
  const move = (d: number, wrap = true) => setSel(() => {
    const n = list.length;
    if (!n) return 0;
    const i = cur + d;
    return wrap ? (i + n) % n : Math.max(0, Math.min(n - 1, i));
  });
  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return; // typing with an input method (e.g. Vietnamese, Chinese): its keys are its own
    const ctrl = e.ctrlKey && !e.metaKey && !e.altKey;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (help && q === '') close(); else if (help) setHelp(false); else close(); }
    else if (help) { if (e.key === 'Enter') { e.preventDefault(); setHelp(false); } }
    else if (e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey) || (ctrl && e.key === 'n')) { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey) || (ctrl && e.key === 'p')) { e.preventDefault(); move(-1); }
    else if (e.key === 'PageDown') { e.preventDefault(); move(8, false); }
    else if (e.key === 'PageUp') { e.preventDefault(); move(-8, false); }
    else if (e.key === 'Enter') { e.preventDefault(); pick(list[cur]); }
  };
  const optId = (i: number) => 'jr-' + i;
  return (
    <div id="jump" onMouseDown={e => { if (e.target === e.currentTarget) close(); }}>
      <div className="jbox" role="dialog" aria-modal="true" aria-label={help ? 'Keyboard shortcuts' : 'Go to'}>
        <div className="jtop">
          <input ref={input} value={q} placeholder={help ? 'Keyboard shortcuts · type to go somewhere' : 'Go to… a chat, a recent place, a view'} enterKeyHint="go"
            role="combobox" aria-expanded={!help} aria-controls="jlist" aria-autocomplete="list" aria-activedescendant={!help && list.length ? optId(cur) : undefined}
            autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
            onChange={e => { setQ(e.target.value); setSel(0); setHelp(false); }} onKeyDown={onKey} />
          <button type="button" className="jx" title="Close (Esc)" aria-label="Close" onClick={close}>✕</button>
        </div>
        {help ? (
          <div className="jlist jhelp">
            <div className="jh">Keyboard shortcuts</div>
            {SHORTCUTS.map(([k, what], i) => (
              <div key={i} className="jk"><span className="keys">{k.split(/\s{2,}/).map(x => <kbd key={x}>{x}</kbd>)}</span><span>{what}</span></div>
            ))}
            <div className="jk tip">On a phone: Enter in the composer adds a line, the Send button sends.</div>
          </div>
        ) : (
          <div className="jlist" id="jlist" role="listbox" aria-label="Places" ref={listEl}>
            {list.map((e, i) => (
              <Fragment key={e.key}>
                {recentN < 0 ? (e.group !== list[i - 1]?.group && <div className="jh">{e.group}</div>)
                  : <>{i === 0 && recentN > 0 && <div className="jh">Recent</div>}{i === recentN && <div className="jh">Places</div>}</>}
                <div id={optId(i)} role="option" aria-selected={i === cur} className={'jr' + (i === cur ? ' on' : '')} onMouseMove={() => { if (i !== cur) setSel(i); }} onClick={() => pick(e)}>
                  {e.net ? <span className={'nd ' + e.net} title={netName(e.net)}>{netLetter(e.net)}</span> : <span className="ji" aria-hidden="true">{e.dot ? <span className={'jdot ' + e.dot} /> : e.icon === 'pill' ? PILL : e.icon}</span>}
                  <span className="jl">{marked(e.label, words)}</span>
                  {e.sub && <span className="js">{e.sub}</span>}
                </div>
              </Fragment>
            ))}
            {!t && places === null && <div className="jh jload">Loading recent places…</div>}
            {!list.length && (
              <div className="jnone">
                <div>Nothing matches “{q.trim()}”</div>
                <div className="tip">Try part of a chat's name, a view (Stream, Activity, Projects, Agents, Drive), a folder (Unread, Archived) or an account.</div>
              </div>
            )}
          </div>
        )}
        <div className="jfoot">
          {help ? <><span><kbd>Esc</kbd> close</span><span>type to search</span><span className="jgrow" /><button type="button" className="jlink" onClick={() => { close(); showHelp(); }}>full guide</button></> : <><span><kbd>↑</kbd><kbd>↓</kbd> choose</span><span><kbd>Enter</kbd> go</span><span><kbd>Esc</kbd> close</span><span><kbd>{MOD}K</kbd> anywhere</span><span className="jgrow" /><button type="button" className="jlink" onClick={() => setHelp(true)}>? shortcuts</button></>}
        </div>
      </div>
    </div>
  );
}
