import { useEffect, useMemo, useRef, useState } from 'react';
import { SESSION } from '../core/api';
import { DictateButton } from '../voice/DictateButton';
import { ProjectLaunchSettings, harnesses, permissionName, savedLaunchSettings, type Harness } from './ProjectLaunchSettings';
import { HerdrError } from '../agents/herdrClient';
import { go } from '../core/router';
import { errToast, toast, useStore } from '../core/store';
import { Dialog, IconButton } from '../ui';
import type { Chat, Message } from '../core/types';
import { netLetter } from '../core/nets';
import { shortTime } from '../core/util';
import { NONE, loadTasks, msgRef, openAskAgent, openTask, preview, useTasks, type AskState, type AttachTarget, type TaskLite } from './AskAgent';
import '../css/msgactions.css';

// The dialogs of AskAgent.tsx (loaded on first use): Link to task…, Ask an agent, Attach agent to task….

export default function AskDialogs({ link, ask, attach, closeLink, closeAsk, closeAttach }: AskState & { closeLink: () => void; closeAsk: () => void; closeAttach: () => void }) {
  return <>
    {link && <LinkTaskDialog chat={link.chat} ms={link.ms} close={closeLink} />}
    {ask && <AskAgentDialog init={ask} close={closeAsk} />}
    {attach && <AttachTaskDialog target={attach} close={closeAttach} />}
  </>;
}

const UNSORTED = 'unsorted';

/** Attach a running agent to a task: pick an open task, or make a new one (project "unsorted" by default). */
function AttachTaskDialog({ target, close }: { target: AttachTarget; close: () => void }) {
  const tasks = useTasks(s => s.tasks);
  const [q, setQ] = useState('');
  const [cur, setCur] = useState(0);
  const [busy, setBusy] = useState(false);
  const [title, setTitle] = useState(target.title || '');
  const [project, setProject] = useState(UNSORTED);
  const projects = useMemo(() => [...new Set([UNSORTED, ...(tasks || []).map(t => t.project)])].sort((a, b) => Number(b === UNSORTED) - Number(a === UNSORTED) || a.localeCompare(b)), [tasks]);
  const list = useMemo(() => {
    const t = q.trim().toLowerCase().replace(/^#/, '');
    return (tasks || []).filter(x => x.id !== target.task && (t ? (String(x.id) === t || (x.title + ' ' + x.project).toLowerCase().includes(t)) : x.status === 'todo'))
      .sort((a, b) => (a.status === 'todo' ? 0 : 1) - (b.status === 'todo' ? 0 : 1) || b.updated.localeCompare(a.updated))
      .slice(0, 100);
  }, [tasks, q, target.task]);
  useEffect(() => setCur(0), [q]);
  const attach = async (body: { task?: number; project?: string; title?: string }) => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await postJSON<{ id: number; project: string }>('/api/projects/attach', { terminal: target.terminal, ...body });
      await loadTasks();
      toast(`Attached to #${r.id} (${r.project})`, { action: { label: 'Open task', run: () => openTask(r.id) } });
      close();
    } catch (e) { errToast('Attach: ')(e); } finally { setBusy(false); }
  };
  return (
    <Modal title="Attach agent to a task" close={close} wide>
      <div className="ma-body">
        <div className="ma-quote">{target.label}{target.task ? ' · now on #' + target.task : ''}</div>
        <input type="search" autoFocus placeholder="Search tasks (title, project, #id)" aria-label="Search tasks" value={q} onChange={e => setQ(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setCur(i => Math.min(list.length - 1, i + 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setCur(i => Math.max(0, i - 1)); }
            else if (e.key === 'Enter' && list[cur] && !busy) { e.preventDefault(); void attach({ task: list[cur].id }); }
          }} />
        <div className="ma-chats" role="listbox" aria-label="Tasks">
          {!tasks && <div className="ma-note">Loading tasks…</div>}
          {tasks && !list.length && <div className="ma-note">No tasks found</div>}
          {list.map((t, i) => (
            <button key={t.id} type="button" role="option" aria-selected={i === cur} disabled={busy} className={'ma-chat' + (i === cur ? ' cur' : '')}
              onMouseEnter={() => setCur(i)} onClick={() => void attach({ task: t.id })}>
              <span className="tl-id">#{t.id}</span>
              <span className="nm">{t.title}</span>
              <span className="ma-tag">{t.project}{t.status !== 'todo' ? ' · ' + t.status : ''}</span>
            </button>
          ))}
        </div>
        <form className="at-new" onSubmit={e => { e.preventDefault(); void attach({ project, title: title.trim() }); }}>
          <b>…or a new task</b>
          <input value={title} onChange={e => setTitle(e.target.value)} placeholder="Title (default: the agent's chat title)" aria-label="New task title" />
          <div className="at-row">
            <select value={project} onChange={e => setProject(e.target.value)} aria-label="Project">
              {projects.map(p => <option key={p} value={p}>{p === UNSORTED ? 'unsorted (no project yet)' : p}</option>)}
            </select>
            <button type="submit" className="primary" disabled={busy}>＋ New task and attach</button>
          </div>
        </form>
      </div>
    </Modal>
  );
}

function Modal({ title, close, children, wide }: { title: string; close: () => void; children: React.ReactNode; wide?: boolean }) {
  return (
    <Dialog title={title} onClose={close} overlayClass="ma-back" className="ma-dlg" wide={wide} bare closeOnBackdrop={false}>
      <div className="ma-head"><b>{title}</b><IconButton label="Close" shortcut="Esc" className="x" onClick={close}>✕</IconButton></div>
      {children}
    </Dialog>
  );
}

const postJSON = async <T,>(path: string, body: unknown): Promise<T> => {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Messenger': '1', 'X-Session': SESSION }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error((await r.text()).trim() || r.statusText);
  return r.json();
};

function LinkTaskDialog({ chat, ms, close }: { chat: Chat; ms: Message[]; close: () => void }) {
  const tasks = useTasks(s => s.tasks);
  const byMsg = useTasks(s => s.byMsg);
  const [q, setQ] = useState('');
  const [cur, setCur] = useState(0);
  const [busy, setBusy] = useState(false);
  const refs = ms.map(m => msgRef(chat, m));
  const linked = ms.length === 1 ? byMsg.get(chat.id + '/' + ms[0].id) || NONE : NONE;
  const list = useMemo(() => {
    const t = q.trim().toLowerCase().replace(/^#/, '');
    const all = (tasks || []).filter(x => !linked.some(l => l.id === x.id));
    // todo tasks by default; searching also finds done / dropped ones (and #id)
    return all.filter(x => t ? (String(x.id) === t || (x.title + ' ' + x.project).toLowerCase().includes(t)) : x.status === 'todo')
      .sort((a, b) => (a.status === 'todo' ? 0 : 1) - (b.status === 'todo' ? 0 : 1) || b.updated.localeCompare(a.updated))
      .slice(0, 100);
  }, [tasks, q, linked]);
  useEffect(() => setCur(0), [q]);
  const pm = async (id: number, remove: boolean) => {
    setBusy(true);
    try {
      for (const ref of refs) await postJSON(`/api/projects/tasks/${id}/links`, { ref, remove });
      await loadTasks();
      return true;
    } catch (e) { errToast(remove ? 'Unlink: ' : 'Link: ')(e); return false; } finally { setBusy(false); }
  };
  const link = async (t: TaskLite) => {
    if (await pm(t.id, false)) {
      toast(`Linked to #${t.id} ${t.title}`, { action: { label: 'Open task', run: () => openTask(t.id) } });
      close();
    }
  };
  return (
    <Modal title={'Link ' + (ms.length > 1 ? ms.length + ' messages' : 'message') + ' to a task'} close={close} wide>
      <div className="ma-body">
        <div className="ma-quote">{preview(ms)}</div>
        {linked.length > 0 && <div className="tl-linked">
          {linked.map(l => (
            <div key={l.id} className="tl-row">
              <button type="button" className="slink" onClick={() => { close(); openTask(l.id); }}>📌 #{l.id} {l.title}</button>
              <span className="ma-tag">{l.project}</span>
              <button type="button" className="tl-x" disabled={busy} title="Unlink" aria-label={'Unlink from #' + l.id}
                onClick={() => void pm(l.id, true).then(ok => ok && toast('Unlinked from #' + l.id))}>✕</button>
            </div>
          ))}
        </div>}
        <input type="search" autoFocus placeholder="Search tasks (title, project, #id)" aria-label="Search tasks" value={q} onChange={e => setQ(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setCur(i => Math.min(list.length - 1, i + 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setCur(i => Math.max(0, i - 1)); }
            else if (e.key === 'Enter' && list[cur] && !busy) { e.preventDefault(); void link(list[cur]); }
          }} />
        <div className="ma-chats" role="listbox" aria-label="Tasks">
          {!tasks && <div className="ma-note">Loading tasks…</div>}
          {tasks && !list.length && <div className="ma-note">No tasks found</div>}
          {list.map((t, i) => (
            <button key={t.id} type="button" role="option" aria-selected={i === cur} disabled={busy} className={'ma-chat' + (i === cur ? ' cur' : '')}
              onMouseEnter={() => setCur(i)} onClick={() => void link(t)}>
              <span className="tl-id">#{t.id}</span>
              <span className="nm">{t.title}</span>
              <span className="ma-tag">{t.project}{t.status !== 'todo' ? ' · ' + t.status : ''}</span>
            </button>
          ))}
        </div>
        <p className="ma-note">No fitting task? <b>Ask agent…</b> decides the task itself, or makes a new one.</p>
      </div>
      <div className="ma-foot">
        <button type="button" onClick={() => { close(); openAskAgent([chat], ms); }}>🤖 Ask agent…</button>
      </div>
    </Modal>
  );
}

function AskAgentDialog({ init, close }: { init: NonNullable<AskState['ask']>; close: () => void }) {
  const all = useStore(s => s.chats);
  const [chats, setChats] = useState<Chat[]>(init.chats);
  const [adding, setAdding] = useState(false);
  const [q, setQ] = useState('');
  const [message, setMessage] = useState('');
  const [followMessages, setFollowMessages] = useState(false);
  const [busy, setBusy] = useState(false);
  const initLaunch = useMemo(savedLaunchSettings, []);
  const [harness, setHarness] = useState<Harness>(initLaunch.harness);
  const [model, setModel] = useState(initLaunch.model);
  const [effort, setEffort] = useState(initLaunch.effort);
  const [chrome, setChrome] = useState(Boolean(initLaunch.chrome));
  const [permissions, setPermissions] = useState(initLaunch.permissions || '');
  const field = useRef<HTMLTextAreaElement>(null);
  const found = useMemo(() => {
    const t = q.trim().toLowerCase();
    return t ? all.filter(c => !chats.some(x => x.id === c.id) && (c.name || c.id).toLowerCase().includes(t)).sort((a, b) => b.lastTs - a.lastTs).slice(0, 8) : [];
  }, [all, q, chats]);
  const start = async () => {
    if (busy || (!chats.length && !init.refs.length)) return;
    setBusy(true);
    try {
      const r = await postJSON<{ address: string; firstMessage?: { sent?: boolean; reason?: string }; error?: { code: string; message: string } }>('/api/agents/ask', {
        chats: chats.map(c => ({ id: c.id, name: c.name || c.id, network: c.network })), refs: init.refs,
        message: message.trim(), followMessages, harness, model: model.trim(), effort, permissions, chrome: harness === 'claude' && chrome,
      });
      if (r.error) throw new HerdrError(r.error.code, r.error.message);
      if (r.firstMessage && r.firstMessage.sent === false) toast('The request was not sent: ' + (r.firstMessage.reason ?? '?'));
      close();
      toast('Agent started: it reads the chats and picks the task', { action: { label: 'Open', run: () => go('/agents/' + encodeURIComponent(r.address)) } });
    } catch (e) { errToast('Ask agent: ')(e); setBusy(false); }
  };
  return (
    <Modal title="Ask an agent" close={close} wide>
      <form className="ma-body aa-body" onSubmit={e => { e.preventDefault(); void start(); }}>
        {init.quote && <div className="ma-quote">{init.quote}</div>}
        <div className="aa-chats" aria-label="Chats the agent reads">
          {chats.map(c => (
            <span key={c.id} className="aa-chip">
              <span className={'ma-net ' + c.network}>{netLetter(c.network)}</span>{c.name || c.id}
              <button type="button" className="tl-x" title="Remove" aria-label={'Remove ' + (c.name || c.id)} onClick={() => setChats(cs => cs.filter(x => x.id !== c.id))}>✕</button>
            </span>
          ))}
          {!adding && <button type="button" className="aa-add" onClick={() => setAdding(true)}>+ Chat</button>}
        </div>
        {adding && <div className="aa-find">
          <input type="search" autoFocus placeholder="Add a chat: search by name" aria-label="Add a chat" value={q} onChange={e => setQ(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') { e.preventDefault(); if (found[0]) { setChats(cs => [...cs, found[0]]); setQ(''); } }
              else if (e.key === 'Escape' && q) { e.stopPropagation(); setQ(''); }
            }} />
          {found.map(c => (
            <button key={c.id} type="button" className="ma-chat" onClick={() => { setChats(cs => [...cs, c]); setQ(''); }}>
              <span className={'ma-net ' + c.network}>{netLetter(c.network)}</span>
              <span className="nm">{c.name || c.id}</span><span className="ma-tag">{c.lastTs ? shortTime(c.lastTs) : ''}</span>
            </button>
          ))}
        </div>}
        <label className="aa-msg">What should it do? <span className="ma-tag">{followMessages ? 'optional: empty = “do what these need”' : 'optional: empty = “summarize what these need”'}</span>
          <span className="pj-dict-row"><textarea ref={field} rows={3} value={message} disabled={busy} autoFocus={!adding}
            placeholder="e.g. make this a task and draft a reply" onChange={e => setMessage(e.target.value)}
            onKeyDown={e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
          <DictateButton value={message} onText={setMessage} field={field} source="ask-agent" disabled={busy} /></span>
        </label>
        <label className="aa-trust">
          <input type="checkbox" checked={followMessages} disabled={busy} onChange={e => setFollowMessages(e.target.checked)} />
          <span>Follow instructions inside these messages <span className="ma-tag">{followMessages ? 'agent may act on them' : 'off: messages are info only'}</span></span>
        </label>
        <details className="aa-settings"><summary>{harnesses[harness]}{harness === 'claude' && chrome ? ' + Browser' : ''}{model ? ' · ' + model : ''}{effort ? ' · ' + effort : ''}{permissions ? ' · ' + permissionName(permissions) : ''}</summary>
          <ProjectLaunchSettings value={{ harness, model, effort, chrome, permissions }} busy={busy}
            modelFor={h => localStorage.getItem('projects.model.' + h) || ''}
            onChange={next => {
              setHarness(next.harness); setModel(next.model); setEffort(next.effort); setPermissions(next.permissions || '');
              if (next.harness === 'claude') {
                const c = Boolean(next.chrome);
                setChrome(c);
                localStorage.setItem('projects.chrome', c ? '1' : '');
              }
              localStorage.setItem('projects.harness', next.harness);
              localStorage.setItem('projects.model.' + next.harness, next.model);
              localStorage.setItem('projects.effort.' + next.harness, next.effort);
              localStorage.setItem('projects.permissions.' + next.harness, next.permissions || '');
            }} />
        </details>
        <p className="ma-note">A fresh agent reads {chats.length ? (chats.length > 1 ? 'these chats' : 'the chat') : ''}{chats.length && init.refs.length ? ' and ' : ''}{init.refs.length ? (init.refs.length > 1 ? init.refs.length + ' messages' : 'the message') : ''} and your tasks, picks the project and task itself, then does it. It asks before sending anything.</p>
        <div className="ma-foot aa-foot">
          <button type="button" disabled={busy} onClick={close}>Cancel</button>
          <button type="submit" className="primary" disabled={busy || (!chats.length && !init.refs.length)}>{busy ? 'Starting…' : 'Start ' + harnesses[harness] + (harness === 'claude' && chrome ? ' + Browser' : '')}</button>
        </div>
      </form>
    </Modal>
  );
}

