// The URL mirrors what the main pane shows, so a reload (or a shared link) comes back to it:
//   /                        chats, nothing open
//   /chat/<id>[?topic=N]     a chat (N = a forum topic; -1 = the forum's topic list)
//   /stream                  the Stream view
//   /activity                the Activity view: your own interactions (Activity.tsx)
//   /projects                the Projects view: ~/projects tasks (Projects.tsx)
//   /meds                    the medication tracker
//   /dictations              the saved dictations (Dictations.tsx)
//   /outgoing                agent-written messages waiting for approval (Outgoing.tsx)
//   /chat-projects           opens Settings → Chat projects over the current view (ChatProjects.tsx); not kept in the URL
//   /agents[/<address>]      the Agents view, with that terminal selected
//   /drive[/<where>]         the Drive view: My Drive, recent|starred|shared, or a folder ID
// Every change of view pushes a history entry, so Back / the phone's back gesture steps back through them.
import { api } from './api';
import { showSettings } from './lazy';
import { openAgentSession } from '../agents/herdrClient';
import type { OpenAgentReq } from '../agents/herdrClient';
import { errToast, getState, openChat, setState, toast, useStore } from './store';
import { pluginView, pluginViews } from './plugins';
import { startTracking } from './trackNavigation';
import type { Chat } from './types';

type S = ReturnType<typeof getState>;

export function pathOf(s: S): string {
  if (s.mode === 'activity') return '/activity';
  if (s.mode === 'projects') return '/projects';
  if (s.mode === 'meds') return '/meds';
  if (s.mode === 'usage') return '/usage';
  if (s.mode === 'dictations') return '/dictations';
  if (s.mode === 'outgoing') return '/outgoing';
  if (s.mode === 'agents') return '/agents' + (s.agent ? '/' + encodeURIComponent(s.agent) : '');
  if (s.mode === 'stream') return '/stream';
  const pv = pluginView(s.mode);
  if (pv) {
    const sub = pv.subPath ? s.subpaths[pv.id] : '';
    return pv.path + (sub ? '/' + encodeURIComponent(sub) : '');
  }
  if (!s.open) return '/';
  const t = s.open.topic;
  return '/chat/' + encodeURIComponent(s.open.chat.id) + (t ? '?topic=' + t : '');
}

const here = () => location.pathname + location.search;
let applying = false; // the state is being set from the URL: don't write it back
let replaceOnce = false;

/** The next URL change replaces the current history entry (e.g. a selection the app made by itself). */
export function replaceNext() { replaceOnce = true; }

async function apply() {
  applying = true;
  try {
    const p = location.pathname, q = new URLSearchParams(location.search);
    const pv = pluginViews().find(v => p === v.path || (v.subPath && p.startsWith(v.path + '/')));
    if (pv) {
      if (pv.subPath) {
        const sub = p.length > pv.path.length + 1 ? decodeURIComponent(p.slice(pv.path.length + 1)) : '';
        setState(s => ({ mode: pv.id, subpaths: { ...s.subpaths, [pv.id]: sub }, navOpen: false }));
      } else {
        setState({ mode: pv.id, navOpen: false });
      }
    } else if (p.startsWith('/agents/session/')) {
      const rest = p.slice('/agents/session/'.length);
      const slash = rest.indexOf('/');
      if (slash > 0) {
        const agent = decodeURIComponent(rest.slice(0, slash));
        const sessionId = decodeURIComponent(rest.slice(slash + 1));
        setState({ mode: 'agents', navOpen: false });
        void openAgentSession({ agent, sessionId }).then(r => {
          if (r.resumed && r.ttlSec) toast(`Resumed ${agent} (auto-stops after ${Math.round(r.ttlSec / 60)}m idle)`);
          replaceNext();
          setState({ mode: 'agents', agent: r.address, navOpen: false });
        }, errToast('Resume agent: '));
      } else {
        setState({ mode: 'agents', navOpen: false });
      }
    } else if (p === '/agents' || p.startsWith('/agents/')) {
      const agent = p.length > 8 ? decodeURIComponent(p.slice(8)) : getState().agent;
      setState({ mode: 'agents', agent, navOpen: false });
    } else if (p === '/projects') {
      setState({ mode: 'projects', navOpen: false });
    } else if (p === '/activity') {
      setState({ mode: 'activity', navOpen: false });
    } else if (p === '/meds') {
      setState({ mode: 'meds', navOpen: false });
    } else if (p === '/usage') {
      setState({ mode: 'usage', navOpen: false });
    } else if (p === '/dictations') {
      setState({ mode: 'dictations', navOpen: false });
    } else if (p === '/outgoing') {
      setState({ mode: 'outgoing', navOpen: false });
    } else if (p === '/chat-projects') {
      setState({ navOpen: false });
      history.replaceState(history.state, '', pathOf(getState()));
      showSettings('chatprojects');
    } else if (p === '/stream') {
      setState({ mode: 'stream', navOpen: false });
    } else if (p.startsWith('/chat/')) {
      const id = decodeURIComponent(p.slice(6));
      const topicQ = q.get('topic');
      const s = getState();
      if (s.open?.chat.id === id && String(s.open.topic || '') === (topicQ || (s.open.chat.isForum ? '-1' : ''))) {
        setState({ mode: 'chats', prevMode: s.mode !== 'chats' ? s.mode : s.prevMode, navOpen: false });
        return;
      }
      let chat: Chat | undefined = s.chats.find(c => c.id === id);
      if (!chat) {
        try { chat = await api<Chat>('/api/chats/' + encodeURIComponent(id)); } catch { /* gone */ }
      }
      if (here() !== p + location.search) return; // the user went elsewhere meanwhile
      if (!chat) { toast('Chat not found: ' + id); setState({ mode: 'chats', open: null }); history.replaceState(null, '', '/'); return; }
      const topic = topicQ !== null ? Number(topicQ) || 0 : undefined;
      openChat(chat, topic);
      setState({ navOpen: false });
    } else {
      setState({ mode: 'chats', open: null, navOpen: false });
    }
  } finally {
    applying = false;
  }
}

/** Go to an app URL (e.g. a place from the Activity view), as a new history entry. */
export function go(path: string) {
  if (path === here()) return;
  history.pushState({ app: (history.state?.app ?? 0) + 1 }, '', path);
  apply();
}

/** Open or auto-resume an agent chat session and navigate to its terminal. */
export function goAgentSession(req: OpenAgentReq) {
  openAgentSession(req).then(r => {
    if (r.resumed && r.ttlSec) toast(`Resumed ${req.agent} (auto-stops after ${Math.round(r.ttlSec / 60)}m idle)`);
    go('/agents/' + encodeURIComponent(r.address));
  }, errToast('Resume agent: '));
}

/** Show what the URL says, then keep the URL in step with the state. */
export function startRouter() {
  const ready = apply();
  addEventListener('popstate', () => { apply(); });
  ready.finally(() => {
    // the URL may have pointed at nothing (e.g. /agents with no selection yet): normalise it
    if (here() !== pathOf(getState())) history.replaceState(null, '', pathOf(getState()));
    startTracking(pathOf);
    useStore.subscribe(s => {
      if (applying) return;
      const next = pathOf(s);
      if (next === here()) return;
      const cur = location.pathname;
      // a selection filling an empty view (or the auto-picked agent) doesn't need its own Back step
      const fill = replaceOnce || (cur === '/agents' && next.startsWith('/agents/'));
      replaceOnce = false;
      if (fill) history.replaceState(null, '', next);
      else history.pushState({ app: (history.state?.app ?? 0) + 1 }, '', next);
    });
  });
}
