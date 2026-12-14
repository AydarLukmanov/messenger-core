// The space switcher sits above the usual messenger filters, also in Stream on phones.
import { useStore, select } from '../core/store';
import { useSpaces, loadSpaces, pickSpace } from '../core/spaces';
import { showSpaces } from '../core/lazy';
import './spaces.css';

export function SpaceBar({ compact = false }: { compact?: boolean }) {
  const { id, options, data, failed } = useSpaces();
  const chats = useStore(s => s.chats);
  if (failed) return <button type="button" onClick={loadSpaces}>Retry loading spaces</button>;
  if (data.revision < 0) return null;
  const current = data.items.find(s => s.id === id);
  const unread = chats.filter(c => c.unread > 0 && !c.archived);
  const change = (value: string) => {
    pickSpace(value);
    select('', '', 'all');
  };
  const picker = <select aria-label="Filter by space" className={'sp-picker' + (id ? ' on' : '')} value={id}
    onChange={e => change(e.target.value)}>
    {options.map(s => {
      const count = unread.filter(s.match).length;
      return <option key={s.id} value={s.id}>{s.name}{count ? ' · ' + count + ' unread' : ''}</option>;
    })}
  </select>;
  if (compact) return data.items.length ? picker : null;
  return <div className="sp-bar">
    {data.items.length ? picker : <span className="sp-caption">Spaces</span>}
    {current && <button type="button" onClick={() => showSpaces({ edit: id })} title="Edit space">Edit</button>}
    <button type="button" className="sp-new" onClick={() => showSpaces({})} title="Group chats, channels and email threads">+ New space</button>
  </div>;
}
