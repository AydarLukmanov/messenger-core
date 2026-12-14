// The app's layout: left panel, chat list, main pane (chat, Stream, other views), phone one-pane behaviour, dialogs.
import { useEffect, useState } from 'react';
import { QuickDictate, QuickDictateButton } from './voice/QuickDictate';
import { Lightbox } from './chat/Media';
import { AccountDialog, Agents, ChatInfoPanel, Meds, Usage, Dictations, Outgoing, NewChatButton, NewChatDialog, Projects, Settings, SpacesDialog } from './core/lazy'; // code-split views (lazy.tsx)
import { ViewPane } from './core/chunkRecovery';
import { Activity } from './activity/Activity';
import { SpaceBar } from './chatlist/SpaceBar';
import { ChatList } from './chatlist/ChatList';
import { ChatPane } from './chat/ChatView';
import { Jump, showJump } from './activity/GoTo';
import { isEditable } from './phone/keyboard';
import { Nav } from './chatlist/Nav';
import { HelpDialog, WhatsNew } from './settings/HelpGuide';
import { setPref, usePrefs } from './core/prefs';
import { Stream } from './activity/Stream';
import { DialogHost, ToastHost } from './ui';
import { AskHost } from './projects/AskAgent';
import { ConnBanner } from './connection/ConnBanner';
import { closeMain, getState, select, setState, switchMode, togglePrevMode, useStore, type Mode } from './core/store';
import { netIds, netName } from './core/nets';
import { pluginViews } from './core/plugins';
import type { Network } from './core/types';
import { acctName, inNode, isTouch, multi } from './core/util';

const CORE_MODE_KEYS: Record<string, Mode> = {
  Digit1: 'chats',
  Digit2: 'agents',
  Digit3: 'projects',
  Digit5: 'stream',
  Digit6: 'activity',
  Digit7: 'meds',
  Digit8: 'usage',
  Digit9: 'dictations',
  Digit0: 'outgoing',
};

const CORE_WORKSPACE_LABELS: Record<string, string> = {
  projects: 'Projects',
  chats: 'Messages',
  outgoing: 'Outgoing',
  agents: 'Agents',
  stream: 'Stream',
  activity: 'Activity',
  meds: 'Meds',
  usage: 'Subscriptions',
  dictations: 'Dictations',
};

export function App() {
  const mode = useStore(s => s.mode);
  const inMain = useStore(s => s.open !== null || s.mode !== 'chats');
  const navOpen = useStore(s => s.navOpen);
  const sidebarPref = mode === 'chats' || mode === 'stream' ? 'hideMessageSidebar' : 'hideWorkspaceSidebar';
  const sidebarCollapsed = usePrefs()[sidebarPref];
  // chats with unread messages (not archived), for the tab title
  const unread = useStore(s => s.chats.reduce((n, c) => n + (c.unread > 0 && !c.archived && !c.mutedUntil ? 1 : 0), 0));

  // Lazy views mount on first visit and stay mounted in the background so switching workspaces never loses state.
  const [mounted, setMounted] = useState<Partial<Record<Mode, boolean>>>(() => ({ [mode]: true }));
  useEffect(() => {
    setMounted(m => (m[mode] ? m : { ...m, [mode]: true }));
  }, [mode]);

  // Phone layout (see styles.css): one pane at a time, the list or (body.in-chat) the chat / stream.
  // Each view has its own URL and history entry (router.ts), so the phone's back gesture returns to the list.
  useEffect(() => { document.body.classList.toggle('in-chat', inMain); }, [inMain]);
  useEffect(() => { document.body.classList.toggle('nav-open', navOpen); }, [navOpen]);
  useEffect(() => { document.body.classList.toggle('agents', mode === 'agents'); }, [mode]);
  useEffect(() => {
    for (const pv of pluginViews()) {
      if (pv.bodyClass) document.body.classList.toggle(pv.bodyClass, mode === pv.id);
    }
  }, [mode]);
  useEffect(() => { document.body.dataset.mode = mode; }, [mode]); // per-view CSS hooks (e.g. quickdictate.css)
  // the chat list column only beside chats and the stream; other views (Projects, Dictations, …) get the full width
  useEffect(() => { document.body.classList.toggle('noside', mode !== 'chats' && mode !== 'stream'); }, [mode]);
  useEffect(() => { document.title = (unread ? `(${unread}) ` : '') + 'Messenger'; }, [unread]);

  // Quick workspace switching (Alt+1..7, Alt+` to flip back): capture phase so it works even inside the Agents terminal.
  useEffect(() => {
    const wsKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
      if (e.code === 'Backquote') {
        e.preventDefault();
        togglePrevMode();
        return;
      }
      const next = CORE_MODE_KEYS[e.code] ?? pluginViews().find(v => v.keyCode === e.code)?.id;
      if (next) {
        e.preventDefault();
        switchMode(next);
      }
    };
    addEventListener('keydown', wsKey, true);
    return () => removeEventListener('keydown', wsKey, true);
  }, []);

  // Esc closes the image viewer or the phone's nav drawer; "/" jumps to the chat search.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const s = getState();
      if (e.key === 'Escape') {
        if (s.viewer) { e.preventDefault(); setState({ viewer: '' }); }
        else if (s.navOpen) { e.preventDefault(); setState({ navOpen: false }); }
      } else if (e.key === '/' && !isEditable(document.activeElement) && !s.dialog) {
        const box = document.getElementById('search') as HTMLInputElement | null;
        if (!box || !box.offsetParent) return; // the list isn't visible (phone in a chat, Agents, Drive)
        e.preventDefault();
        box.focus();
        box.select();
      }
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, []);

  const paneProps = (m: Mode) => ({
    className: 'pane' + (mode !== m ? ' bg' : ''),
    inert: mode !== m,
    'aria-hidden': mode !== m || undefined,
  });

  return (
    <>
      <Nav collapsed={sidebarCollapsed} />
      <div id="scrim" onClick={() => setState({ navOpen: false })} />
      <div className="workspace">
        <header className="workspace-bar">
          <button className="sidebar-toggle" type="button" aria-controls="nav" aria-expanded={!sidebarCollapsed}
            aria-label={sidebarCollapsed ? 'Show sidebar' : 'Hide sidebar'} title={sidebarCollapsed ? 'Show sidebar' : 'Hide sidebar'}
            onClick={() => setPref(sidebarPref, !sidebarCollapsed)}>☰</button>
          <QuickDictateButton />
          <RecentToggle />
          {sidebarCollapsed && <HeaderSwitchers mode={mode} />}
        </header>
        <div className="workspace-content">
          <aside id="side">
            <Tools />
            <SpaceBar />
            <ChatList />
          </aside>
          <main id="main">
            <button id="mback" type="button" title="Back to the list (or swipe right)" aria-label="Back" onClick={() => (history.state?.app ? history.back() : closeMain())}>‹</button>
            <div {...paneProps('chats')}><ViewPane visible={mode === 'chats'}><ChatPane /></ViewPane></div>
            <div {...paneProps('stream')}><ViewPane visible={mode === 'stream'}><Stream visible={mode === 'stream'} /></ViewPane></div>
            <div {...paneProps('activity')}><ViewPane visible={mode === 'activity'}><Activity visible={mode === 'activity'} /></ViewPane></div>
            {mounted.projects && <div {...paneProps('projects')}><Projects visible={mode === 'projects'} /></div>}
            {mounted.agents && <div {...paneProps('agents')}><Agents visible={mode === 'agents'} /></div>}
            {mounted.meds && <div {...paneProps('meds')}><Meds visible={mode === 'meds'} /></div>}
            {mounted.usage && <div {...paneProps('usage')}><Usage visible={mode === 'usage'} /></div>}
            {mounted.dictations && <div {...paneProps('dictations')}><Dictations visible={mode === 'dictations'} /></div>}
            {mounted.outgoing && <div {...paneProps('outgoing')}><Outgoing visible={mode === 'outgoing'} /></div>}
            {pluginViews().map(pv => mounted[pv.id] && (
              <div key={pv.id} {...paneProps(pv.id)}><ViewPane visible={mode === pv.id}><pv.Component visible={mode === pv.id} /></ViewPane></div>
            ))}
          </main>
        </div>
      </div>
      <AccountDialog />
      <Jump />
      <NewChatDialog />
      <SpacesDialog />
      <ChatInfoPanel />
      <Settings />
      <HelpDialog />
      <WhatsNew />
      <DialogHost />
      <AskHost />
      <QuickDictate />
      <ToastHost />
      <ConnBanner />
      <Viewer />
      <Lightbox />
    </>
  );
}

/** 🕘 Recent first: one flat list, newest on top, instead of the usual grouping (Projects: tasks of all projects; chats: pins don't jump the queue). */
export function RecentToggle() {
  const on = usePrefs().recentFirst;
  return <button className={'recent-toggle' + (on ? ' on' : '')} type="button" aria-pressed={on}
    title={on ? 'Recent first is on: tasks of all projects in one list, newest on top; chats by last message only (click for the usual grouping)'
      : 'Recent first: tasks of all projects in one list, newest on top (each shows its project); chats by last message only, pins not on top'}
    aria-label="Recent first" onClick={() => setPref('recentFirst', !on)}>🕘</button>;
}

function HeaderSwitchers({ mode }: { mode: Mode }) {
  const accounts = useStore(s => s.accounts);
  const networks = useStore(s => s.networks);
  const sel = useStore(s => s.sel);
  const messaging = mode === 'chats' || mode === 'stream';
  const choices: { net: Network | ''; acct: string; label: string }[] = [{ net: '', acct: '', label: 'All messengers' }];
  const order = networks.length ? networks.map(n => n.id) : netIds();
  for (const net of order) {
    const networkAccounts = accounts.filter(a => a.network === net);
    if (networkAccounts.length === 0) continue;
    choices.push({ net, acct: networkAccounts.length === 1 ? networkAccounts[0].id : '', label: netName(net) });
    if (networkAccounts.length > 1) {
      for (const account of networkAccounts) choices.push({ net, acct: account.id, label: acctName(accounts, account) });
    }
  }
  const workspaceLabels: [string, string][] = [
    ...Object.entries(CORE_WORKSPACE_LABELS),
    ...pluginViews().map(pv => [pv.id, pv.label] as [string, string]),
  ];
  const key = ({ net, acct }: { net: string; acct: string }) => net + '/' + acct;
  const current = choices.find(choice => key(choice) === key(sel));
  return (
    <>
      <select aria-label="Workspace" value={mode} onChange={e => switchMode(e.currentTarget.value as Mode)}>
        {workspaceLabels.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
      <select aria-label="Messenger" value={messaging && current ? key(current) : ''} onChange={e => {
        const choice = choices.find(choice => key(choice) === e.currentTarget.value);
        if (choice) select(choice.net, choice.acct, 'all');
      }}>
        <option value="" disabled>Messengers</option>
        {choices.map(choice => <option key={key(choice)} value={key(choice)}>{choice.label}</option>)}
      </select>
    </>
  );
}

function Tools() {
  const mode = useStore(s => s.mode), search = useStore(s => s.search);
  const sel = useStore(s => s.sel), accounts = useStore(s => s.accounts);
  // phone: a dot on ☰ when chats outside the selected messenger/account have unread messages
  const unreadElsewhere = useStore(s => s.chats.some(c => c.unread > 0 && !c.archived && !inNode(c, s.sel.net, s.sel.acct)));
  // under the ☰ button (phone): what the list is filtered to
  const node = !sel.net ? '' : sel.acct && multi(accounts, sel.net) ? acctName(accounts, accounts.find(a => a.id === sel.acct)) : netName(sel.net);
  const filter = [node, sel.folder === 'unread' ? 'Unread' : sel.folder === 'archived' ? 'Archived' : ''].filter(Boolean).join(' · ');
  const openNav = () => setState({ navOpen: true });
  const tab = (m: typeof mode, label: string, title: string) => (
    <div className={'tab t-' + m + (mode === m ? ' on' : '')} role="tab" tabIndex={0} aria-selected={mode === m} title={title}
      onClick={() => switchMode(m)}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); switchMode(m); } }}>{label}</div>
  );
  const onSearchKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (search) setState({ search: '' }); else e.currentTarget.blur();
    } else if (e.key === 'Enter' && isTouch.matches) {
      e.currentTarget.blur(); // phone: the keyboard's search key just hides the keyboard so the results show
    } else if (e.key === 'ArrowDown' || (e.key === 'Enter' && search)) {
      // into the list: the first chat row (Enter opens the first match)
      const first = document.querySelector<HTMLElement>('#chats .chat');
      if (!first) return;
      e.preventDefault();
      if (e.key === 'Enter') first.click(); else first.focus();
    }
  };
  return (
    <div id="tools">
      <div id="views" role="tablist" aria-label="Views">
        <button id="menu" type="button" title="Messengers & folders (phone: swipe right from the left edge)" aria-label={'Messengers & folders' + (unreadElsewhere ? ' (unread elsewhere)' : '')} onClick={openNav}>☰{unreadElsewhere && <span className="nl-dot" />}</button>
        {tab('chats', 'Chats', 'Chat list')}
        {tab('stream', 'Stream', 'All messages of the selected messengers, newest first')}
        {tab('activity', 'Activity', 'Your activity: where you went and what you did')}
        {tab('meds', 'Meds', 'Medication tracker')}
        {tab('usage', 'Subscriptions', 'Subscription capabilities and limits')}
        <button id="jumpbtn" type="button" title="Go to… (⌘K / Ctrl+K): recent places, views, chats" aria-label="Go to…" onClick={showJump}>⤳</button>
        <NewChatButton />
      </div>
      {filter && <div id="msel" role="button" tabIndex={0} title="Change messenger or folder" onClick={openNav}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openNav(); } }}>{filter}</div>}
      <div id="searchrow">
        <input id="search" type="search" enterKeyHint="search" placeholder={'Search chats & messages' + (filter ? ' in ' + filter : '')} aria-label="Search chats by name and messages by text"
          title="Search chats by name and the stored messages of all chats (/). Esc clears, ↓ or Enter goes to the results"
          value={search} onChange={e => setState({ search: e.target.value })} onKeyDown={onSearchKey} />
        <QuickDictateButton />
      </div>
    </div>
  );
}

function Viewer() {
  const url = useStore(s => s.viewer);
  return <div id="viewer" className={url ? 'show' : ''} title={url ? 'Click or press Esc to close' : undefined} onClick={() => setState({ viewer: '' })}>{url && <img alt="" src={url} />}</div>;
}
