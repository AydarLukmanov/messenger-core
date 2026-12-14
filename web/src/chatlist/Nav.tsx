import type { ReactNode } from 'react';
import { useEffect } from 'react';
import { list, summary } from '../agents/herdrClient';
import { NotifySettings } from '../settings/NotifySettings';
import { select, setState, showAccount, switchMode, useStore } from '../core/store';
import { showSettings } from '../core/lazy';
import { useOutgoingCount } from '../outgoing/outgoingCount';
import { showHelp } from '../settings/HelpGuide';
import { fullscreenSupported, toggleFullscreen, useFullscreen } from '../core/fullscreen';
import { useSpaces } from '../core/spaces';
import { netName, netUI } from '../core/nets';
import { pluginViews } from '../core/plugins';
import type { Account, Folder, Network } from '../core/types';
import { acctName, inFolder, inNode, stateClass, stateLabel } from '../core/util';

const ALT = typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac') ? '⌥' : 'Alt+';

/** Keyboard for the div rows: Enter / Space act like a click. */
const press = (fn: () => void) => ({
  role: 'button', tabIndex: 0,
  onKeyDown: (e: React.KeyboardEvent) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); fn(); } },
});

/** The left panel: parallel Workspaces on top (all keep their state), Messengers & folders below. */
export function Nav({ collapsed }: { collapsed: boolean }) {
  const accounts = useStore(s => s.accounts), networks = useStore(s => s.networks), chats = useStore(s => s.chats), sel = useStore(s => s.sel), authEnabled = useStore(s => s.authEnabled);
  const mode = useStore(s => s.mode), herdr = useStore(s => s.herdr), open = useStore(s => s.open), agent = useStore(s => s.agent);
  const agents = mode === 'agents';
  const toApprove = useOutgoingCount();
  const elsewhere = mode !== 'chats' && mode !== 'stream';
  const full = useFullscreen();

  // agent counts next to "Agents" (the Agents view updates them itself while it is open)
  useEffect(() => {
    if (agents) return;
    const load = () => list().then(l => setState({ herdr: summary(l.terminals) }), () => setState({ herdr: null }));
    load();
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [agents]);
  const match = useSpaces(s => s.match);
  const unread = (net: string, acct: string, f: Folder) => chats.filter(c => match(c) && inNode(c, net, acct) && inFolder(c, f) && c.unread > 0).length;
  const totalUnread = unread('', '', 'all');
  const rows: ReactNode[] = [];

  const node = (label: string, net: Network | '', acct: string, depth: number, a?: Account) => {
    const here = sel.net === net && sel.acct === acct;
    const n = unread(net, acct, 'all');
    const settings = (e: React.MouseEvent) => { e.stopPropagation(); showAccount(a!.id); };
    const on = here && !elsewhere && sel.folder === 'all';
    rows.push(
      <div key={net + '/' + acct} className={`nv d${depth}${depth ? '' : ' grp'}${on ? ' on' : ''}`} {...press(() => select(net, acct, 'all'))}
        aria-current={on || undefined} aria-expanded={here && !elsewhere}
        title={a ? acctName(accounts, a) + ' · ' + stateLabel(a) + (a.error ? '\n' + a.error : '') : label + (n ? ` · ${n} chat${n > 1 ? 's' : ''} with unread messages` : '')}
        onClick={() => select(net, acct, 'all')}>
        <span className={'ic ' + (net || 'all')} aria-hidden="true" />
        <span className="lb">{label}</span>
        {a && <button type="button" className="gear" title="Account settings" aria-label={'Settings: ' + acctName(accounts, a)} onClick={settings}>⋯</button>}
        {a && a.state !== 'connected'
          ? <span className={'st ' + stateClass(a.state)} title={'Not connected: ' + stateLabel(a) + '. Click to open the account'} onClick={settings}>{stateLabel(a)}</span>
          : n > 0 && <span className="ct" title={`${n} chat${n > 1 ? 's' : ''} with unread messages`}>{n}</span>}
      </div>,
    );
    if (!here || elsewhere) return;
    const inboxLabel = (net && netUI(net).inbox) || 'All chats';
    const folders: [Folder, string][] = [['all', inboxLabel], ['unread', 'Unread'], ['archived', 'Archived']];
    for (const [f, name] of folders) {
      const fn = f === 'all' ? 0 : unread(net, acct, f);
      rows.push(
        <div key={net + '/' + acct + '/' + f} className={`nv f d${depth + 1}${sel.folder === f ? ' on' : ''}`} {...press(() => select(net, acct, f))}
          aria-current={sel.folder === f || undefined} onClick={() => select(net, acct, f)}>
          <span className="lb">{name}</span>
          {fn > 0 && <span className="ct">{fn}</span>}
        </div>,
      );
    }
  };

  node('All messengers', '', '', 0);
  const netOrder = Array.from(new Set([...networks.map(n => n.id), ...accounts.map(a => a.network)]));
  for (const net of netOrder) {
    const accs = accounts.filter(a => a.network === net);
    if (accs.length === 1) node(netName(net), net, accs[0].id, 0, accs[0]);
    else if (accs.length > 1) {
      node(netName(net), net, '', 0);
      for (const a of accs) node((a.label || a.id).replace(/@gmail\.com$/, ''), net, a.id, 1, a);
    }
  }
  return (
    <nav id="nav" className={collapsed ? 'collapsed' : undefined} aria-label="Workspaces, messengers and folders">
      <div className="nv-ws" role="navigation" aria-label="Workspaces">
        <div className={'nv grp ws main' + (mode === 'projects' ? ' on' : '')}
          title={`Projects and tasks (~/projects) (${ALT}3 · ${ALT}\` flips back)`}
          {...press(() => switchMode('projects'))} aria-current={mode === 'projects' || undefined} onClick={() => switchMode('projects')}>
          <span className="ic proj" aria-hidden="true" />
          <span className="lb">Projects</span>
          <span className="kb" aria-hidden="true">{ALT}3</span>
        </div>
        <div className={'nv grp ws main' + (mode === 'chats' ? ' on' : '')}
          title={'Messages' + (open ? ' · ' + (open.chat.name || open.chat.id) : '') + ` (${ALT}1 · ${ALT}\` flips back)`}
          {...press(() => switchMode('chats'))} aria-current={mode === 'chats' || undefined} onClick={() => switchMode('chats')}>
          <span className="ic all" aria-hidden="true" />
          <span className="lb">Messages</span>
          {totalUnread > 0 && <span className="ct" title={`${totalUnread} chat${totalUnread > 1 ? 's' : ''} with unread messages`}>{totalUnread}</span>}
          <span className="kb" aria-hidden="true">{ALT}1</span>
        </div>
        <div className={'nv grp ws' + (mode === 'outgoing' ? ' on' : '')}
          title={`Outgoing: messages agents wrote, waiting for you to approve (${ALT}0)`}
          {...press(() => switchMode('outgoing'))} aria-current={mode === 'outgoing' || undefined} onClick={() => switchMode('outgoing')}>
          <span aria-hidden="true">⇪</span>
          <span className="lb">Outgoing</span>
          {toApprove > 0 && <span className="st warn" title={`${toApprove} message${toApprove > 1 ? 's' : ''} to approve`}>{toApprove} to approve</span>}
          <span className="kb" aria-hidden="true">{ALT}0</span>
        </div>
        <div className={'nv grp ws' + (agents ? ' on' : '')}
          title={'Agents' + (agent ? ' · ' + agent : '') + ` — herdr-core terminals (${ALT}2 · ${ALT}\` flips back)`}
          {...press(() => switchMode('agents'))} aria-current={agents || undefined} onClick={() => switchMode('agents')}>
          <span className="ic herdr" aria-hidden="true" />
          <span className="lb">Agents</span>
          {herdr === null ? <span className="st" title="herdr-core isn't running on this Mac">off</span>
            : herdr && (herdr.blocked ? <span className="st bad" title="waiting for you">{herdr.blocked} blocked</span>
              : herdr.working ? <span className="st warn" title="agents busy">{herdr.working} working</span>
                : herdr.agents > 0 && <span className="ct" title={herdr.agents + ' agents, all idle'}>{herdr.agents}</span>)}
          <span className="kb" aria-hidden="true">{ALT}2</span>
        </div>
        <div className={'nv grp ws' + (mode === 'stream' ? ' on' : '')}
          title={`Stream: all messages newest first (${ALT}5 · ${ALT}\` flips back)`}
          {...press(() => switchMode('stream'))} aria-current={mode === 'stream' || undefined} onClick={() => switchMode('stream')}>
          <span className="ic stream" aria-hidden="true" />
          <span className="lb">Stream</span>
          <span className="kb" aria-hidden="true">{ALT}5</span>
        </div>
        <div className={'nv grp ws' + (mode === 'activity' ? ' on' : '')}
          title={`Activity: where you went and what you did (${ALT}6 · ${ALT}\` flips back)`}
          {...press(() => switchMode('activity'))} aria-current={mode === 'activity' || undefined} onClick={() => switchMode('activity')}>
          <span className="ic act" aria-hidden="true" />
          <span className="lb">Activity</span>
          <span className="kb" aria-hidden="true">{ALT}6</span>
        </div>
        <div className={'nv grp ws' + (mode === 'meds' ? ' on' : '')}
          title={`Medication tracker (${ALT}7)`}
          {...press(() => switchMode('meds'))} aria-current={mode === 'meds' || undefined} onClick={() => switchMode('meds')}>
          <svg className="meds-icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <g transform="rotate(-45 8 8)" stroke="currentColor" strokeWidth="1.5">
              <rect x="1" y="4.5" width="14" height="7" rx="3.5" fill="none" />
              <path d="M8 4.5v7" />
            </g>
          </svg>
          <span className="lb">Meds</span>
          <span className="kb" aria-hidden="true">{ALT}7</span>
        </div>
        <div className={'nv grp ws' + (mode === 'usage' ? ' on' : '')}
          title={`Subscription capabilities and limits (${ALT}8)`}
          {...press(() => switchMode('usage'))} aria-current={mode === 'usage' || undefined} onClick={() => switchMode('usage')}>
          <span aria-hidden="true">◴</span>
          <span className="lb">Subscriptions</span>
          <span className="kb" aria-hidden="true">{ALT}8</span>
        </div>
        <div className={'nv grp ws' + (mode === 'dictations' ? ' on' : '')}
          title={`Dictations: everything you dictated, to copy again (${ALT}9)`}
          {...press(() => switchMode('dictations'))} aria-current={mode === 'dictations' || undefined} onClick={() => switchMode('dictations')}>
          <span aria-hidden="true">🗣</span>
          <span className="lb">Dictations</span>
          <span className="kb" aria-hidden="true">{ALT}9</span>
        </div>
        {pluginViews().map(pv => (
          <div key={pv.id} className={'nv grp ws' + (mode === pv.id ? ' on' : '')}
            title={(pv.title || pv.label) + (pv.keyHint ? ` (${ALT}${pv.keyHint} · ${ALT}\` flips back)` : '')}
            {...press(() => switchMode(pv.id))} aria-current={mode === pv.id || undefined} onClick={() => switchMode(pv.id)}>
            {pv.icon}
            <span className="lb">{pv.label}</span>
            {pv.keyHint && <span className="kb" aria-hidden="true">{ALT}{pv.keyHint}</span>}
          </div>
        ))}
      </div>
      <div className="nv-div" />
      {rows}
      <div className="nv add" title="Connect an account" {...press(() => setState({ navOpen: false, dialog: { kind: 'add' } }))}
        onClick={() => setState({ navOpen: false, dialog: { kind: 'add' } })}>+ Add account</div>
      <div className="nv-bottom">
        <NotifySettings />
        <button type="button" className="nv" title="Settings: theme, text size, send key, notifications, start view, accounts, chat projects"
          onClick={() => { setState({ navOpen: false }); showSettings(); }}>
          <span className="gearic" aria-hidden="true">⚙</span> Settings
        </button>
        <button type="button" className="nv" title="Guide: how things work, shortcuts, phone gestures, what each network can do (also ? for shortcuts)"
          onClick={() => { setState({ navOpen: false }); showHelp(); }}>
          <span className="gearic" aria-hidden="true">?</span> Help
        </button>
        {fullscreenSupported() && (
          <button type="button" className="nv" aria-pressed={full} title={full ? 'Exit full screen (also Esc)' : 'Full screen: hide the browser bars and tabs'}
            onClick={() => { setState({ navOpen: false }); toggleFullscreen(); }}>
            <span className="gearic" aria-hidden="true">{full ? '⤡' : '⤢'}</span> {full ? 'Exit full screen' : 'Full screen'}
          </button>
        )}
        {authEnabled && (
          <form method="POST" action="/logout">
            <button type="submit" className="nv">Sign out</button>
          </form>
        )}
      </div>
    </nav>
  );
}
