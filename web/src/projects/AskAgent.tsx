import { lazy, Suspense, useEffect } from 'react';
import { create } from 'zustand';
import { api } from '../core/api';
import { ErrorBoundary, lazyImport } from '../core/chunkRecovery';
import { getState, setState } from '../core/store';
import type { Chat, Message } from '../core/types';
import { editableText } from '../core/util';
import './askagent.css';

const Dialogs = lazy(lazyImport(() => import('./AskDialogs')));

// Messages ↔ tasks (pm task #2), from the chat view:
//   Link to task…  a message (or several) → pm link (POST /api/projects/tasks/{id}/links, projects_ask.go);
//                  linked messages show a 📌 #id badge that opens the task in Projects.
//   Ask agent…     one or more chats and/or messages → a fresh agent chat (POST /api/agents/ask) that reads
//                  them (msg) and the tasks (pm), picks the project / task itself, and acts.
//   Attach to task…  a running agent (Agents / Projects) → recorded as a run on a task, or on a new one
//                  (default project "unsorted"): POST /api/projects/attach.

export type TaskLite = { id: number; project: string; title: string; status: 'todo' | 'done' | 'dropped'; updated: string; links?: { ref: string; note?: string }[] };
export type Linked = { id: number; title: string; project: string };

/** msg:<network>/<chat id>/<message id>: the ref msg and pm use. */
export const msgRef = (chat: Pick<Chat, 'network' | 'id'>, m: Pick<Message, 'id'>) => 'msg:' + chat.network + '/' + chat.id + '/' + m.id;
/** "<chat id>/<message id>" from a ref: the key of byMsg. */
const msgKey = (ref: string) => { const r = ref.slice(4); const a = r.indexOf('/'); return a < 0 ? '' : r.slice(a + 1); };

export const NONE: Linked[] = [];
export const useTasks = create<{ tasks: TaskLite[] | null; byMsg: Map<string, Linked[]> }>(() => ({ tasks: null, byMsg: new Map() }));
let loading: Promise<void> | null = null;
/** (Re)loads the tasks and which messages are linked to them. */
export function loadTasks(): Promise<void> {
  return loading ||= api<{ tasks: TaskLite[] }>('/api/projects').then(r => {
    const byMsg = new Map<string, Linked[]>();
    for (const t of r.tasks) for (const l of t.links || []) {
      if (!l.ref.startsWith('msg:')) continue;
      const k = msgKey(l.ref);
      byMsg.set(k, [...(byMsg.get(k) || []), { id: t.id, title: t.title, project: t.project }]);
    }
    useTasks.setState({ tasks: r.tasks, byMsg });
  }).finally(() => { loading = null; });
}

/** Projects opens this task (Projects.tsx reads and clears it). */
export const useFocusTask = create<{ id: number | null }>(() => ({ id: null }));
export function openTask(id: number) {
  useFocusTask.setState({ id });
  setState({ mode: 'projects', navOpen: false });
}

/** On a message: the tasks it is linked to; a tap opens the task. */
export function LinkedBadge({ m }: { m: Message }) {
  const ts = useTasks(s => s.byMsg.get(m.chatId + '/' + m.id) || NONE);
  if (!ts.length) return null;
  return <>{ts.map(t => (
    <button key={t.id} type="button" className="tl-badge" title={'Linked to task #' + t.id + ': ' + t.title + ' (' + t.project + ') · open in Projects'}
      onClick={e => { e.stopPropagation(); openTask(t.id); }}>📌 #{t.id}</button>
  ))}</>;
}

// ---------- the dialogs, opened from anywhere, rendered once by AskHost ----------
/** attach: an agent terminal to attach to a task (Agents → ⋯, Projects → Unsorted agents; projects/attach.go). */
export type AttachTarget = { terminal: string; label: string; title?: string; task?: number };
export type AskState = { link: { chat: Chat; ms: Message[] } | null; ask: { chats: Chat[]; refs: string[]; quote?: string } | null; attach?: AttachTarget | null };
const useAsk = create<AskState>(() => ({ link: null, ask: null, attach: null }));
export const openAttachTask = (t: AttachTarget) => { useAsk.setState({ attach: t }); void loadTasks(); };
export const openLinkTask = (chat: Chat, ms: Message[]) => { useAsk.setState({ link: { chat, ms } }); void loadTasks(); };
export const openAskAgent = (chats: Chat[], ms: Message[] = []) => {
  const c = chats[0];
  useAsk.setState({ ask: { chats, refs: c ? ms.map(m => msgRef(c, m)) : [], quote: ms.length ? preview(ms) : undefined } });
};

export const preview = (ms: Message[]) => {
  const t = (editableText(ms[0]) || ms[0].text || ms[0].fileName || '').replace(/\s+/g, ' ');
  return ms.length > 1 ? ms.length + ' messages' : '“' + (t.length > 90 ? t.slice(0, 90) + '…' : t) + '”';
};

export function AskHost() {
  const { link, ask, attach } = useAsk();
  useEffect(() => { void loadTasks().catch(() => {}); }, []); // the 📌 badges
  if (!link && !ask && !attach) return null;
  return <ErrorBoundary scope="dialog"><Suspense fallback={null}><Dialogs link={link} ask={ask} attach={attach}
    closeLink={() => useAsk.setState({ link: null })} closeAsk={() => useAsk.setState({ ask: null })} closeAttach={() => useAsk.setState({ attach: null })} /></Suspense></ErrorBoundary>;
}

/** For the chat header / row menu: the chat being asked about. */
export const askAboutChat = (c: Chat) => openAskAgent([getState().chats.find(x => x.id === c.id) || c]);
