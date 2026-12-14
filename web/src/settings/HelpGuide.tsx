import { useEffect, useMemo, useRef, useState } from 'react';
import { HELP, HINTS, WHATS_NEW, helpText, type HelpItem, type HintId } from './help';
import { setPref, usePrefs, getPrefs } from '../core/prefs';
import { useStore } from '../core/store';
import { netName } from '../core/nets';
import { isTouch } from '../core/util';
import type { Network } from '../core/types';
import './help.css';

// Help and discoverability: the in-app guide (showHelp(), from Go to…, Settings and the left panel),
// the first-run "What's new" card, one-time hints and the tips shown when no chat is open.
// All text comes from help.ts (not "Help.tsx": that name clashes with help.ts on a case-insensitive disk).

let openHelp: (section: string) => void = () => {};
/** Opens the guide, optionally at a section of help.ts (e.g. 'keys', 'nets'). */
export const showHelp = (section = '') => openHelp(section || 'all');

function Keys({ keys }: { keys?: string[] }) {
  if (!keys?.length) return null;
  return <span className="hp-keys">{keys.map(k => <kbd key={k}>{k}</kbd>)}</span>;
}

function Item({ i }: { i: HelpItem }) {
  return (
    <div className={'hp-it' + (i.d ? '' : ' short')}>
      <div className="hp-t"><b>{i.t}</b><Keys keys={i.keys} /></div>
      {i.d && <div className="hp-d">{i.d}</div>}
      {i.nets && <div className="hp-nets">{(Object.entries(i.nets) as [Network, string][]).map(([n, v]) => (
        <span key={n} className={'hp-net ' + n}><b>{netName(n)}</b> {v}</span>
      ))}</div>}
    </div>
  );
}

export function HelpDialog() {
  const [section, setSection] = useState(''); // '' = closed, 'all' = every section
  const [q, setQ] = useState('');
  openHelp = s => { setSection(s); setQ(''); };
  const box = useRef<HTMLDivElement>(null), body = useRef<HTMLDivElement>(null), before = useRef<Element | null>(null);
  const open = !!section;

  useEffect(() => {
    if (!open) {
      const b = before.current as HTMLElement | null;
      before.current = null;
      if (b?.isConnected && document.activeElement === document.body) b.focus?.({ preventScroll: true });
      return;
    }
    before.current = document.activeElement;
    setTimeout(() => box.current?.focus(), 0);
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); e.stopPropagation(); setSection(''); } };
    addEventListener('keydown', key, true);
    return () => removeEventListener('keydown', key, true);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const el = section === 'all' ? null : body.current?.querySelector('#hp-' + section);
    if (el) el.scrollIntoView({ block: 'start' }); else body.current?.scrollTo(0, 0);
  }, [section, open]);

  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = useMemo(() => HELP.map(s => ({
    ...s, items: words.length ? s.items.filter(i => { const t = helpText(i) + ' ' + s.title.toLowerCase(); return words.every(w => t.includes(w)); }) : s.items,
  })).filter(s => s.items.length), [q]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!open) return null;
  const close = () => setSection('');

  return (
    <div id="help" data-noswipe onMouseDown={e => { if (e.target === e.currentTarget) close(); }}>
      <div className="hp-box" role="dialog" aria-modal="true" aria-labelledby="hp-title" tabIndex={-1} ref={box}>
        <div className="hp-top">
          <h3 id="hp-title">Guide</h3>
          <input type="search" value={q} placeholder="Find in the guide…" aria-label="Find in the guide" onChange={e => setQ(e.target.value)} />
          <button type="button" className="hp-x" title="Close (Esc)" aria-label="Close" onClick={close}>✕</button>
        </div>
        {!words.length && (
          <div className="hp-tabs" role="navigation" aria-label="Sections">
            {HELP.map(s => (
              <button key={s.id} type="button" className={section === s.id ? 'on' : ''} onClick={() => setSection(s.id)}>
                <span aria-hidden="true">{s.icon}</span> {s.title}
              </button>
            ))}
          </div>
        )}
        <div className="hp-body" ref={body}>
          {shown.map(s => (
            <section key={s.id} id={'hp-' + s.id}>
              <h4><span aria-hidden="true">{s.icon}</span> {s.title}</h4>
              {s.items.map((i, n) => <Item key={n} i={i} />)}
            </section>
          ))}
          {!shown.length && <p className="hp-none">Nothing in the guide matches “{q.trim()}”. The README has more.</p>}
        </div>
      </div>
    </div>
  );
}

/** The first-run (and after an update) "What's new" card; dismissing it is kept in prefs (tipsSeen). */
export function WhatsNew() {
  const prefs = usePrefs();
  const dialog = useStore(s => !!s.dialog);
  if (prefs.tipsSeen >= WHATS_NEW.version || dialog) return null;
  const done = () => setPref('tipsSeen', WHATS_NEW.version);
  return (
    <div id="whatsnew" role="complementary" aria-label={WHATS_NEW.title}>
      <div className="wn-top">
        <b>{WHATS_NEW.title}</b>
        <button type="button" className="wn-x" title="Dismiss" aria-label="Dismiss" onClick={done}>✕</button>
      </div>
      <ul>{WHATS_NEW.items.map(([icon, text]) => <li key={text}><span className="wn-i" aria-hidden="true">{icon}</span><span>{text}</span></li>)}</ul>
      <div className="wn-foot">
        <button type="button" onClick={() => { done(); showHelp(); }}>Open the guide</button>
        <button type="button" className="primary" onClick={done}>Got it</button>
      </div>
    </div>
  );
}

const hintOff = (id: HintId) => getPrefs().hintsOff.split(' ').includes(id);
/** Marks a one-time hint as seen (dismissed, or the feature was used). */
export function dismissHint(id: HintId) {
  if (!hintOff(id)) setPref('hintsOff', (getPrefs().hintsOff + ' ' + id).trim());
}

// Using the feature retires its hint: a right-click / long-press on a message or a chat row.
let watching = false;
function watchHints() {
  if (watching) return;
  watching = true;
  addEventListener('contextmenu', e => {
    const t = e.target as Element | null;
    if (t?.closest?.('#msgs')) dismissHint('msgmenu');
    else if (t?.closest?.('#chats .chat')) dismissHint('chatmenu');
  }, true);
}

/** A one-time, dismissible tip line (text from help.ts HINTS). */
export function Hint({ id }: { id: HintId }) {
  const prefs = usePrefs();
  useEffect(watchHints, []);
  if (prefs.hintsOff.split(' ').includes(id)) return null;
  return (
    <div className={'hint hint-' + id} role="note">
      <span>{HINTS[id][isTouch.matches ? 1 : 0]}</span>
      <button type="button" title="Don't show this tip again" aria-label="Dismiss tip" onClick={e => { e.stopPropagation(); dismissHint(id); }}>✕</button>
    </div>
  );
}

/** What the chat pane shows when no chat is open. */
export function NoChatTips() {
  return (
    <div className="nochat">
      <div className="nochat-t">Select a chat</div>
      <ul>
        <li>Right-click or long-press a message or a chat for more</li>
        <li><kbd>/</kbd> searches chats and messages, <kbd>N</kbd> starts a new chat</li>
        <li><kbd>{navigator.platform.startsWith('Mac') ? '⌘K' : 'Ctrl+K'}</kbd> goes anywhere, <kbd>?</kbd> lists the shortcuts</li>
      </ul>
      <button type="button" className="nochat-guide" onClick={() => showHelp()}>Open the guide</button>
    </div>
  );
}
