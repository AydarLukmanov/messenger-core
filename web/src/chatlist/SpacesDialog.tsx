// Bulk source picker and the quick space checklist opened from a conversation menu.
import { useRef, useState } from 'react';
import { create } from 'zustand';
import { useStore, select, toast } from '../core/store';
import { membership, pickSpace, saveSpaces, useSpaces, type Space, type Spaces } from '../core/spaces';
import type { Chat } from '../core/types';
import { acctName } from '../core/util';
import { useGrowingWindow } from '../core/windowing';
import { Dialog, confirmDialog } from '../ui';

type Request = { chat?: Chat; edit?: string };
const useEditor = create(() => ({ request: null as Request | null, snapshot: null as Spaces | null }));
export function showSpaces(request: Request) {
  const snapshot = useSpaces.getState().data;
  if (snapshot.revision < 0) { toast('Spaces haven’t loaded yet. Try again in a moment.'); return; }
  useEditor.setState({ request, snapshot });
}
const close = () => useEditor.setState({ request: null, snapshot: null });

export function SpacesDialog() {
  const { request, snapshot } = useEditor();
  return request && snapshot ? <Editor request={request} snapshot={snapshot} /> : null;
}

const withId = (ids: string[], id: string, on: boolean) => on ? [...ids, id] : ids.filter(x => x !== id);
function toggleChat(s: Space, c: Chat): Space {
  const byAccount = s.accounts.includes(c.account);
  const on = !membership(s)(c);
  return {
    ...s, chats: withId(s.chats, c.id, on && !byAccount),
    except: withId(s.except, c.id, !on && byAccount),
  };
}

function Editor({ request, snapshot }: { request: Request; snapshot: Spaces }) {
  const { chat, edit } = request;
  const [items, setItems] = useState(snapshot.items);
  const [assign, setAssign] = useState(!!chat && !!items.length);
  const [draft, update] = useState<Space>(() => items.find(s => s.id === edit) || {
    id: Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'), name: '',
    accounts: [], chats: chat ? [chat.id] : [], except: [],
  });
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const save = async (next: Space[], open = false) => {
    setBusy(true);
    try {
      await saveSpaces({ revision: snapshot.revision, items: next });
      if (open) { pickSpace(draft.id); select('', '', 'all'); }
      close();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); setBusy(false); }
  };
  const remove = async () => {
    if (await confirmDialog({ title: 'Delete space?', body: 'Remove “' + items.find(s => s.id === edit)?.name + '” from your filters? All chats and messages will stay where they are.', ok: 'Delete space', danger: true }))
      void save(items.filter(s => s.id !== edit));
  };
  const submit = () => {
    if (assign) return save(items);
    const next = { ...draft, name: draft.name.trim() };
    if (['All spaces', 'Unsorted', ...items.filter(s => s.id !== edit).map(s => s.name)].some(n => n.toLowerCase() === next.name.toLowerCase())) {
      setError('That name is already in use. Choose another name.');
      return;
    }
    return save(edit ? items.map(s => s.id === edit ? next : s) : [...items, next], !edit && !chat);
  };
  return <Dialog title={assign ? 'Chat spaces' : edit ? 'Edit space' : 'New space'} wide={!assign}
    onClose={() => { if (!busy) close(); }} closeOnBackdrop={false}>
    <div className="sp-form" inert={busy}>
      {assign && chat ? <>
        <p className="ui-text">Show <b>{chat.name || chat.id}</b> in any of these spaces.</p>
        <div className="sp-list">
          {items.map(s => <label className="sp-row" key={s.id}>
            <input type="checkbox" checked={membership(s)(chat)} onChange={() => setItems(items.map(i => i === s ? toggleChat(s, chat) : i))} />
            <span>{s.name}</span>
          </label>)}
        </div>
        <button type="button" onClick={() => { setAssign(false); setError(''); }}>+ New space</button>
      </> : <Sources draft={draft} update={update} />}
    </div>
    {error && <div className="ui-err" role="alert">{error}</div>}
    <div className="ui-actions sp-actions">
      {edit && <button type="button" className="ui-danger-text" disabled={busy} onClick={remove}>Delete space</button>}
      <button type="button" disabled={busy} onClick={close}>Cancel</button>
      <button type="button" className="primary" disabled={busy || (!assign && !draft.name.trim())} onClick={submit}>
        {busy ? 'Saving…' : assign || edit ? 'Save' : 'Create space'}
      </button>
    </div>
  </Dialog>;
}

function Sources({ draft, update }: { draft: Space; update: (s: Space) => void }) {
  const accounts = useStore(s => s.accounts), chats = useStore(s => s.chats);
  const [query, setQuery] = useState(''), [only, setOnly] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const match = membership(draft), q = query.trim().toLowerCase();
  const labels = new Map(accounts.map(a => [a.id, acctName(accounts, a)]));
  const shown = chats.filter(c => (!only || match(c)) && (!q || [c.name, c.id, labels.get(c.account)].some(v => v?.toLowerCase().includes(q))));
  const limit = useGrowingWindow(box, shown.length, q + only);
  const toggleAccount = (id: string, checked: boolean) => update({
    ...draft, accounts: withId(draft.accounts, id, checked),
    except: draft.except.filter(c => !c.startsWith(id + ':')),
  });
  return <>
    <input data-autofocus aria-label="Space name" maxLength={60} placeholder="Space name, e.g. Work" value={draft.name}
      onChange={e => update({ ...draft, name: e.target.value })} />
    <details className="sp-accounts">
      <summary>Whole accounts{draft.accounts.length ? ' · ' + draft.accounts.length : ''}</summary>
      <p className="ui-text">Include future chats and email threads too. Uncheck individual chats below to leave them out.</p>
      {accounts.map(a => <label className="sp-row" key={a.id}>
        <input type="checkbox" checked={draft.accounts.includes(a.id)} onChange={e => toggleAccount(a.id, e.target.checked)} />
        <span>{labels.get(a.id)}</span>
      </label>)}
    </details>
    <div className="sp-tools">
      <input type="search" aria-label="Find chats" placeholder="Find chats, channels or email subjects" value={query}
        onChange={e => { setQuery(e.target.value); box.current?.scrollTo(0, 0); }} />
      <button type="button" aria-pressed={only} onClick={() => { setOnly(!only); box.current?.scrollTo(0, 0); }}>Selected · {chats.filter(match).length}</button>
    </div>
    <div className="sp-list" ref={box}>
      {!shown.length && <p className="ui-text">{q ? 'No matching chats' : only ? 'No chats selected' : 'No chats yet'}</p>}
      {shown.slice(0, limit).map(c => <label className="sp-row" key={c.id}>
        <input type="checkbox" checked={match(c)} onChange={() => update(toggleChat(draft, c))} />
        <span>{c.name || c.id}<small>{labels.get(c.account) || c.account}{c.archived && ' · Archived'}{!match(c) && draft.accounts.includes(c.account) && ' · Excluded'}</small></span>
      </label>)}
    </div>
  </>;
}
