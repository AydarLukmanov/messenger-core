// Chat projects, a page inside Settings (Settings.tsx; /chat-projects opens it): which of the user's pm projects (~/projects) are discussed in which chat,
// how often, and a note. Stored by chat_projects.go; agents read it with `msg projects` when they go through
// a day of messages and sort them by project. Two views: by chat (assign) and by project (overview).
import { useEffect, useMemo, useState } from 'react';
import { SESSION, api } from '../core/api';
import { go } from '../core/router';
import { errToast, useStore } from '../core/store';
import { netName } from '../core/nets';
import type { Chat } from '../core/types';
import '../css/meds.css';
import './chatprojects.css';

type Project = { name: string; about: string; todo: number };
type Link = { chatId: string; project: string; often?: Often; note?: string; updated: number };
type Often = '' | 'main' | 'often' | 'sometimes' | 'rarely';
const OFTEN: [Often, string][] = [['', 'how often?'], ['main', 'main topic'], ['often', 'often'], ['sometimes', 'sometimes'], ['rarely', 'rarely']];
const OFTEN_RANK: Record<string, number> = { main: 0, often: 1, sometimes: 2, '': 3, rarely: 4 };

async function post(body: unknown) {
  const r = await fetch('/api/projects/chats', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Messenger': '1', 'X-Session': SESSION }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error((await r.text()).trim() || r.statusText);
}

const PAGE = 60;
const day = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

export function ChatProjects({ leave }: { leave: () => void }) {
  const chats = useStore(s => s.chats);
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [links, setLinks] = useState<Link[]>([]);
  const [problem, setProblem] = useState('');
  const [view, setView] = useState<'chats' | 'projects'>('chats');
  const [show, setShow] = useState<'all' | 'linked' | 'unlinked'>('all');
  const [q, setQ] = useState('');
  const [limit, setLimit] = useState(PAGE);

  const load = () => api<{ projects: Project[]; links: Link[] }>('/api/projects/chats').then(
    r => { setProjects(r.projects); setLinks(r.links); setProblem(''); },
    e => setProblem('Could not load: ' + (e as Error).message));
  useEffect(() => { void load(); }, []);

  const byChat = useMemo(() => {
    const m = new Map<string, Link[]>();
    for (const l of links) m.set(l.chatId, [...(m.get(l.chatId) ?? []), l]);
    return m;
  }, [links]);
  const chatById = useMemo(() => new Map(chats.map(c => [c.id, c])), [chats]);

  const save = async (l: Link, remove = false) => {
    const before = links;
    const rest = links.filter(x => !(x.chatId === l.chatId && x.project === l.project));
    setLinks(remove ? rest : [...rest, { ...l, updated: Date.now() }]);
    try { await post({ chatId: l.chatId, project: l.project, often: l.often ?? '', note: l.note ?? '', remove }); }
    catch (e) { setLinks(before); errToast('Chat projects: ')(e); }
  };

  const needle = q.trim().toLowerCase();
  const rows = useMemo(() => {
    let list = chats.filter(c => byChat.has(c.id) || !c.archived);
    if (show === 'linked') list = list.filter(c => byChat.has(c.id));
    if (show === 'unlinked') list = list.filter(c => !byChat.has(c.id));
    if (needle) list = list.filter(c => (c.name || c.id).toLowerCase().includes(needle)
      || (byChat.get(c.id) ?? []).some(l => l.project.toLowerCase().includes(needle) || (l.note ?? '').toLowerCase().includes(needle)));
    return [...list].sort((a, b) => b.lastTs - a.lastTs);
  }, [chats, byChat, show, needle]);

  const linkedChats = byChat.size;
  const openChat = (id: string) => { leave(); go('/chat/' + encodeURIComponent(id)); };
  return <div className="cp">
    <header className="cp-top">
      <span className="cp-sub">{linkedChats} chat{linkedChats === 1 ? '' : 's'} linked</span>
      <div className="cp-seg" role="tablist" aria-label="View">
        <button role="tab" aria-selected={view === 'chats'} className={view === 'chats' ? 'on' : ''} onClick={() => setView('chats')}>By chat</button>
        <button role="tab" aria-selected={view === 'projects'} className={view === 'projects' ? 'on' : ''} onClick={() => setView('projects')}>By project</button>
      </div>
    </header>
    <div className="cp-content">
      {problem && <p role="status" className="cp-error">{problem}</p>}
      {!projects && !problem && <p role="status">Loading…</p>}
      {projects && view === 'chats' && <>
        <p className="cp-help">Say which of your projects you discuss in each chat. Agents read this with <code>msg projects</code> when they go through your messages.</p>
        <div className="cp-tools">
          <input type="search" placeholder="Find a chat, project or note" aria-label="Find a chat, project or note" value={q}
            onChange={e => { setQ(e.target.value); setLimit(PAGE); }} />
          <select aria-label="Show" value={show} onChange={e => { setShow(e.target.value as typeof show); setLimit(PAGE); }}>
            <option value="all">All chats</option>
            <option value="linked">With projects</option>
            <option value="unlinked">Without projects</option>
          </select>
        </div>
        {rows.length === 0 && <p className="cp-empty">No chats match.</p>}
        <ul className="cp-list">
          {rows.slice(0, limit).map(c => <ChatRow key={c.id} chat={c} links={byChat.get(c.id) ?? []} projects={projects} save={save} openChat={openChat} />)}
        </ul>
        {rows.length > limit && <button className="cp-more" onClick={() => setLimit(n => n + PAGE)}>Show more ({rows.length - limit} left)</button>}
      </>}
      {projects && view === 'projects' && <ByProject openChat={openChat} projects={projects} links={links} chatById={chatById}
        pick={name => { setView('chats'); setShow('all'); setQ(name); setLimit(PAGE); }} />}
    </div>
  </div>;
}

function ChatName({ chat, id, openChat }: { chat?: Chat; id: string; openChat: (id: string) => void }) {
  return <button type="button" className="cp-chat" title="Open the chat" onClick={() => openChat(id)}>
    <strong>{chat?.name || id}</strong>
    {chat && <span className="dict-src">{netName(chat.network)}{chat.isGroup ? ' · group' : ''}</span>}
  </button>;
}

function ChatRow({ chat, links, projects, save, openChat }: { openChat: (id: string) => void; chat: Chat; links: Link[]; projects: Project[]; save: (l: Link, remove?: boolean) => void }) {
  const [edit, setEdit] = useState<string | null>(null); // project being edited
  const free = projects.filter(p => !links.some(l => l.project === p.name));
  const sorted = [...links].sort((a, b) => (OFTEN_RANK[a.often ?? ''] - OFTEN_RANK[b.often ?? '']) || a.project.localeCompare(b.project));
  return <li className="cp-row">
    <div className="cp-head">
      <ChatName chat={chat} id={chat.id} openChat={openChat} />
      {chat.lastTs > 0 && <span className="cp-when">{day.format(chat.lastTs * 1000)}</span>}
    </div>
    <div className="cp-chips">
      {sorted.map(l => <button key={l.project} type="button" className={'cp-chip o-' + (l.often || 'none') + (edit === l.project ? ' on' : '')}
        title={(l.note ? l.note + '\n' : '') + 'Edit how often and the note'} onClick={() => setEdit(edit === l.project ? null : l.project)}>
        {l.project}{l.often && <span className="cp-often">{l.often === 'main' ? '★' : l.often}</span>}{l.note && <span className="cp-hasnote" aria-label="has a note">✎</span>}
      </button>)}
      {free.length > 0 && <select className="cp-add" aria-label={'Add a project to ' + (chat.name || chat.id)} value=""
        onChange={e => { const p = e.target.value; if (p) { save({ chatId: chat.id, project: p, updated: 0 }); setEdit(p); } }}>
        <option value="">+ project</option>
        {free.map(p => <option key={p.name} value={p.name}>{p.name}</option>)}
      </select>}
    </div>
    {edit && links.some(l => l.project === edit) && <Editor key={edit} link={links.find(l => l.project === edit)!} save={save} close={() => setEdit(null)} />}
  </li>;
}

function Editor({ link, save, close }: { link: Link; save: (l: Link, remove?: boolean) => void; close: () => void }) {
  const [note, setNote] = useState(link.note ?? '');
  const commitNote = () => { if (note.trim() !== (link.note ?? '')) save({ ...link, note: note.trim() }); };
  return <div className="cp-edit">
    <div className="cp-edit-row">
      <strong>{link.project}</strong>
      <select aria-label="How often" value={link.often ?? ''} onChange={e => save({ ...link, often: e.target.value as Often })}>
        {OFTEN.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
      </select>
      <button type="button" className="cp-remove" onClick={() => { save(link, true); close(); }}>Remove</button>
      <button type="button" onClick={() => { commitNote(); close(); }}>Done</button>
    </div>
    <textarea rows={2} placeholder="What you discuss here about this project (optional)" value={note}
      onChange={e => setNote(e.target.value)} onBlur={commitNote}
      onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitNote(); close(); } else if (e.key === 'Escape') { e.stopPropagation(); close(); } }} />
  </div>;
}

function ByProject({ projects, links, chatById, pick, openChat }: { openChat: (id: string) => void; projects: Project[]; links: Link[]; chatById: Map<string, Chat>; pick: (project: string) => void }) {
  const used = projects.filter(p => links.some(l => l.project === p.name));
  const unused = projects.filter(p => !links.some(l => l.project === p.name));
  return <>
    {used.length === 0 && <p className="cp-empty">No links yet. In <em>By chat</em>, add projects to your chats.</p>}
    {used.map(p => {
      const ls = links.filter(l => l.project === p.name).sort((a, b) => (OFTEN_RANK[a.often ?? ''] - OFTEN_RANK[b.often ?? '']) || (chatById.get(b.chatId)?.lastTs ?? 0) - (chatById.get(a.chatId)?.lastTs ?? 0));
      return <div key={p.name} className="meds-card cp-proj">
        <h2><button type="button" className="cp-projname" title="Show these chats in By chat" onClick={() => pick(p.name)}>{p.name}</button>
          <span className="cp-sub">{ls.length} chat{ls.length === 1 ? '' : 's'}</span></h2>
        {p.about && <p className="cp-about" title={p.about}>{p.about.replace(/^#\s*\S+\s*/, '')}</p>}
        <ul className="cp-plist">
          {ls.map(l => <li key={l.chatId}>
            <ChatName chat={chatById.get(l.chatId)} id={l.chatId} openChat={openChat} />
            {l.often && <span className={'cp-often o-' + l.often}>{l.often === 'main' ? 'main topic' : l.often}</span>}
            {l.note && <span className="cp-note">{l.note}</span>}
          </li>)}
        </ul>
      </div>;
    })}
    {unused.length > 0 && <p className="cp-unused">No chats yet: {unused.map(p => p.name).join(', ')}</p>}
  </>;
}
