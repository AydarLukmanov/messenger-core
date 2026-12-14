import { Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { showShortcuts } from '../activity/GoTo';
import { showHelp } from './HelpGuide';
import { canOfferInstall, installApp, setNotify, setPreview, setSound, useNotify } from './notify';
import { MOD_KEY, resetPrefs, setPref, usePrefs, type AppSize, type StartView, type TextSize } from '../core/prefs';
import { setState, showAccount, useStore } from '../core/store';
import { useTheme, type ThemeChoice } from '../core/theme';
import { confirmDialog } from '../ui';
import { netName } from '../core/nets';
import { ErrorBoundary } from '../core/chunkRecovery';
import { pluginSettings, pluginViews } from '../core/plugins';
import { acctName, stateClass, stateLabel } from '../core/util';
import './settings.css';
import { onEscape } from '../core/escLayers';
import { ChatProjects } from '../core/lazy';
import { VoiceSettings } from './VoiceSettings';

// Settings: look (theme, text size, density, account tags), composer keys, notifications, the start view,
// links to each account's own settings, and the Chat projects page. Opened from the left panel's bottom, from Go to… (⌘K) or showSettings().
// Every change applies at once and is kept in localStorage (prefs.ts; the theme in theme.ts).

/** 'main' = the settings list; 'chatprojects' = the Chat projects page inside the dialog (ChatProjects.tsx). */
export type SettingsPage = 'main' | 'chatprojects';
let pending: SettingsPage | null = null; // asked for before the dialog mounted (a /chat-projects link at start-up)
let openSettings: (p: SettingsPage) => void = p => { pending = p; };
export const showSettings = (page: SettingsPage = 'main') => openSettings(page);

type Opt<T> = [T, string, string?];

function Seg<T extends string>({ label, value, opts, onChange }: { label: string; value: T; opts: Opt<T>[]; onChange: (v: T) => void }) {
  return (
    <div className="st-seg" role="radiogroup" aria-label={label}>
      {opts.map(([v, text, title]) => (
        <button key={v} type="button" role="radio" aria-checked={value === v} className={value === v ? 'on' : ''} title={title} onClick={() => onChange(v)}>{text}</button>
      ))}
    </div>
  );
}

function Row({ title, hint, children }: { title: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="st-row">
      <div className="st-lb"><b>{title}</b>{hint && <small>{hint}</small>}</div>
      <div className="st-ctl">{children}</div>
    </div>
  );
}

function Check({ title, hint, checked, disabled, why, onChange }: { title: string; hint?: string; checked: boolean; disabled?: boolean; why?: string; onChange: (v: boolean) => void }) {
  return (
    <label className={'st-row st-check' + (disabled ? ' off' : '')} title={disabled ? why : undefined}>
      <div className="st-lb"><b>{title}</b>{hint && <small>{hint}</small>}</div>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)} />
    </label>
  );
}

const THEMES: Opt<ThemeChoice>[] = [['auto', '◐ Auto', 'Follow the system setting'], ['light', '☀︎ Light'], ['dark', '☾ Dark']];
const APP_SIZES: Opt<AppSize>[] = [['auto', 'Auto', 'Larger on an iPad or tablet, normal on a computer and phone'], ['s', 'S'], ['m', 'M'], ['l', 'L'], ['xl', 'XL'], ['xxl', 'XXL']];
const SIZES: Opt<TextSize>[] = [['small', 'Small'], ['normal', 'Normal'], ['large', 'Large'], ['xlarge', 'Larger']];
const CORE_STARTS: Opt<StartView>[] = [
  ['last', 'Last place', 'Where you were when you last used the app'], ['chats', 'Chats'], ['stream', 'Stream'],
  ['activity', 'Activity'], ['projects', 'Projects'], ['agents', 'Agents'],
  ['meds', 'Meds'],
  ['usage', 'Subscriptions'],
  ['dictations', 'Dictations'],
  ['outgoing', 'Outgoing'],
];

export function Settings() {
  const [page, setPage] = useState<SettingsPage | null>(null);
  const open = page !== null, sub = page === 'chatprojects';
  useEffect(() => { openSettings = setPage; if (pending) { setPage(pending); pending = null; } }, []);
  const prefs = usePrefs(), theme = useTheme();
  const accounts = useStore(s => s.accounts);
  const nt = useNotify();
  const box = useRef<HTMLDivElement>(null), before = useRef<Element | null>(null);

  useEffect(() => {
    if (!open) {
      const b = before.current as HTMLElement | null;
      before.current = null;
      if (b?.isConnected && document.activeElement === document.body) b.focus?.({ preventScroll: true });
      return;
    }
    before.current = document.activeElement;
    setTimeout(() => box.current?.focus(), 0);
    return onEscape(() => {
      if (document.activeElement?.closest('.cp-edit')) return false; // Esc closes the note editor first
      setPage(p => (p === 'chatprojects' ? 'main' : null));
    });
  }, [open]);
  useEffect(() => { if (open) box.current?.focus(); }, [open, page]); // the clicked button went away with its page
  if (!open) return null;

  const close = () => setPage(null);
  const goAccount = (id: string) => { close(); showAccount(id); };

  return (
    <div id="settings" onMouseDown={e => { if (e.target === e.currentTarget) close(); }}>
      <div className={'st-box' + (sub ? ' st-wide' : '')} role="dialog" aria-modal="true" aria-labelledby="st-title" tabIndex={-1} ref={box}>
        <div className="st-top">
          {sub && <button type="button" className="st-x st-back" title="Back to Settings (Esc)" aria-label="Back to Settings" onClick={() => setPage('main')}>‹</button>}
          <h3 id="st-title">{sub ? 'Chat projects' : 'Settings'}</h3>
          <button type="button" className="st-x" title="Close (Esc)" aria-label="Close" onClick={close}>✕</button>
        </div>
        {sub ? <div className="st-body st-page"><ChatProjects leave={close} /></div> : <div className="st-body">
          <section>
            <h4>Appearance</h4>
            <Row title="Theme"><Seg label="Theme" value={theme.choice} opts={THEMES} onChange={theme.set} /></Row>
            <Row title="App text size" hint="All text: lists, menus, buttons, messages. Auto is larger on an iPad">
              <Seg label="App text size" value={prefs.appSize} opts={APP_SIZES} onChange={v => setPref('appSize', v)} />
            </Row>
            <Row title="Message text size" hint={<span style={{ fontSize: 'var(--msg-fs)' }}>The quick brown fox jumps over the lazy dog</span>}>
              <Seg label="Message text size" value={prefs.textSize} opts={SIZES} onChange={v => setPref('textSize', v)} />
            </Row>
            <Check title="Compact layout" hint="Smaller rows in the chat list and tighter message bubbles" checked={prefs.compact} onChange={v => setPref('compact', v)} />
            <Check title="Show account tags" hint="The account name next to a chat, when a messenger has several accounts" checked={prefs.accountTags} onChange={v => setPref('accountTags', v)} />
          </section>

          <section>
            <h4>Writing</h4>
            <Row title="Send a message with" hint="On a phone the Send button sends and Enter adds a line">
              <Seg label="Send key" value={prefs.sendKey} onChange={v => setPref('sendKey', v)}
                opts={[['enter', 'Enter', 'Enter sends, Shift+Enter adds a line'], ['mod', MOD_KEY + 'Enter', MOD_KEY + 'Enter sends, Enter adds a line']]} />
            </Row>
          </section>

          <section>
            <h4>Notifications</h4>
            <Check title="Notify about new messages" checked={nt.on} disabled={!!nt.why && !nt.on} why={nt.why}
              hint={nt.why || (nt.perm === 'denied' ? 'Blocked for this site: allow notifications in the browser\'s site settings, then turn this on'
                : 'While Messenger is open; not for muted or archived chats, nor the chat you are looking at' + (nt.perm === 'default' ? '. The browser asks once' : ''))}
              onChange={v => { void setNotify(v); }} />
            <Check title="Play a sound" checked={nt.sound} disabled={!nt.on} why="Turn on notifications first" onChange={setSound} />
            <Check title="Show message text" hint="Off: only “New message”, e.g. for a lock screen" checked={nt.preview} disabled={!nt.on} why="Turn on notifications first" onChange={setPreview} />
            {canOfferInstall() && (
              <Row title="Install as an app" hint="Own window, icon in the dock / home screen, unread count on the icon">
                <button type="button" onClick={() => { void installApp(); }}>⤓ Install</button>
              </Row>
            )}
          </section>

          <section>
            <h4>Start</h4>
            <Row title="Open the app on" hint="When you open the app's address without a chat or view in it">
              <select value={prefs.startView} aria-label="Open the app on" onChange={e => setPref('startView', e.target.value as StartView)}>
                {[...CORE_STARTS, ...pluginViews().map(pv => [pv.id, pv.label, pv.title] as Opt<StartView>)].map(([v, t, title]) => <option key={v} value={v} title={title}>{t}</option>)}
              </select>
            </Row>
          </section>

          <section>
            <h4>Accounts</h4>
            {!accounts.length && <p className="st-none">No accounts connected yet.</p>}
            {accounts.map(a => (
              <div key={a.id} className="st-row st-acct">
                <span className={'nd ' + a.network} aria-hidden="true" />
                <div className="st-lb"><b>{acctName(accounts, a) || netName(a.network)}</b><small>{netName(a.network)} · <span className={'st-state ' + stateClass(a.state)}>{stateLabel(a)}</span></small></div>
                <button type="button" onClick={() => goAccount(a.id)} title="Sign-in, sync and account options">Account settings…</button>
              </div>
            ))}
            <div className="st-links">
              <button type="button" onClick={() => { close(); setState({ dialog: { kind: 'add' } }); }}>+ Add account</button>
            </div>
          </section>

          <section>
            <h4>Projects</h4>
            <Row title="Chat projects" hint="Which of your projects you discuss in which chat. Agents use it when they go through your messages">
              <button type="button" onClick={() => setPage('chatprojects')}>Set up…</button>
            </Row>
          </section>

          <VoiceSettings />

          {pluginSettings().map(({ id, Component }) => <ErrorBoundary key={id} scope="dialog"><Suspense fallback={null}><Component /></Suspense></ErrorBoundary>)}

          <section className="st-foot">
            <span><button type="button" className="st-link" onClick={() => { close(); showHelp(); }}>Guide &amp; tips</button> · <button type="button" className="st-link" onClick={() => { close(); showShortcuts(); }}>Keyboard shortcuts (?)</button></span>
            <button type="button" className="st-link" onClick={() => { confirmDialog({ title: 'Reset settings?', body: 'All settings on this page go back to their defaults. The theme stays.', ok: 'Reset' }).then(ok => { if (ok) resetPrefs(); }); }}>Reset to defaults</button>
          </section>
        </div>}
      </div>
    </div>
  );
}
