import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { api, chatURL } from '../core/api';
import { openContact, showNewChat, type Contact } from './NewChat';
import { errToast, toast, useStore } from '../core/store';
import type { Chat, Network } from '../core/types';
import { chatHasCap, isEmailChat, netUI } from '../core/nets';
import { MEDIA_ICON, acctName, copyText, dayLabel, hue, initials } from '../core/util';
import './contacts.css';
import { onEscape } from '../core/escLayers';

// Chat info panel (click the chat's name in its header): picture, phone/username/about,
// members of groups, how many photos/videos/files are stored. Server: web_contacts.go.
// Also a person's profile opened from an @mention in a group (MentionNames.tsx), with a Message button.

interface Member { name: string; detail?: string; admin?: boolean; me?: boolean; contactId?: string }
interface Details {
  id: string; network: Network; account: string; name: string; isGroup: boolean;
  phone?: string; username?: string; email?: string; about?: string; link?: string; bot?: boolean; channel?: boolean;
  memberCount?: number; members?: Member[]; media: Record<string, number>; messages: number; firstTs?: number; note?: string;
}

/** person: a profile opened from an @mention, shown over the chat that was open (from) */
const useCI = create<{ chat: Chat | null; person?: Contact; from?: string }>(() => ({ chat: null }));
export const showChatInfo = (chat: Chat, person?: Contact) =>
  useCI.setState({ chat, person, from: person ? useStore.getState().open?.chat.id : chat.id });
const close = () => useCI.setState({ chat: null, person: undefined, from: undefined });

const MEDIA_NAME: Record<string, [string, string]> = {
  photo: ['photo', 'photos'], video: ['video', 'videos'], document: ['file', 'files'], audio: ['audio', 'audio'],
  voice: ['voice message', 'voice messages'], sticker: ['sticker', 'stickers'],
};

export function ChatInfoPanel() {
  const chat = useCI(s => s.chat);
  const person = useCI(s => s.person);
  const from = useCI(s => s.from);
  const open = useStore(s => s.open?.chat.id);
  // follow the open chat: another chat opened closes the panel
  useEffect(() => { if (chat && open !== from) close(); }, [open, chat, from]);
  useEffect(() => (chat ? onEscape(close) : undefined), [!!chat]);
  if (!chat) return null;
  return (
    <div className="ci-ov" onMouseDown={e => { if (e.target === e.currentTarget) close(); }}>
      <aside className="ci-panel" role="dialog" aria-modal="true" aria-label="Chat info">
        <Info key={chat.id} chat={chat} person={person} />
      </aside>
    </div>
  );
}

function Info({ chat, person }: { chat: Chat; person?: Contact }) {
  const accounts = useStore(s => s.accounts);
  const [d, setD] = useState<Details | null>(null);
  const [err, setErr] = useState('');
  const [pic, setPic] = useState(true);
  const [filter, setFilter] = useState('');
  const [opening, setOpening] = useState('');

  useEffect(() => {
    let stale = false;
    api<Details>(chatURL(chat.id, '/info' + (person ? '?name=' + encodeURIComponent(person.name) : '')))
      .then(r => { if (!stale) setD(r); })
      .catch(e => { if (!stale) setErr(e instanceof Error ? e.message : String(e)); });
    return () => { stale = true; };
  }, [chat.id, person]);

  const ui = netUI(chat.network);
  const email = isEmailChat(accounts, chat);
  const name = d?.name || chat.name || chat.id;
  const acct = acctName(accounts, accounts.find(a => a.id === chat.account));
  const kind = (ui.chatKind as string) || (d?.channel ? 'Channel' : chat.isGroup ? 'Group' : d?.bot ? 'Bot' : 'Contact');
  const copy = (label: string, v: string) => copyText(v).then(() => toast(label + ' copied'), errToast());
  const row = (label: string, v?: string, link?: string) => v ? (
    <div className="ci-row">
      <div className="ci-lb">{label}</div>
      <div className="ci-v">{link ? <a href={link} target="_blank" rel="noopener noreferrer">{v}</a> : v}</div>
      <button type="button" className="ci-copy" title={'Copy ' + label.toLowerCase()} aria-label={'Copy ' + label.toLowerCase()} onClick={() => copy(label, v)}>⧉</button>
    </div>) : null;

  const members = (d?.members || []).filter(m => !filter || (m.name + ' ' + (m.detail || '')).toLowerCase().includes(filter.toLowerCase()));
  const pickMember = (m: Member) => {
    if (!m.contactId || opening) return;
    if (email) { close(); showNewChat('email', m.contactId, chat.account); return; }
    setOpening(m.contactId);
    openContact({ account: chat.account, id: m.contactId, name: m.name })
      .then(close, errToast("Couldn't open the chat: ")).finally(() => setOpening(''));
  };
  const memberTitle = (ui.memberTitle as string) || (chatHasCap(accounts, chat, 'contacts') ? 'Message privately' : '');
  const media = Object.entries(d?.media || {}).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);

  return (
    <>
      <div className="ci-top">
        <button type="button" className="ci-x" title="Close (Esc)" aria-label="Close" onClick={close}>✕</button>
        <div className="ci-av" style={{ background: `hsl(${hue(chat.id)} 40% 38%)` }}>
          <span>{initials(name)}</span>
          {pic && !ui.noAvatar && <img src={chatURL(chat.id, '/avatar')} alt="" onError={() => setPic(false)} />}
        </div>
        <div className="ci-name">{name}</div>
        {person && <button type="button" className="ci-msg" disabled={!!opening} onClick={() => {
          setOpening(person.id);
          openContact(person).then(close, errToast("Couldn't open the chat: ")).finally(() => setOpening(''));
        }}>{opening ? 'Opening…' : 'Message'}</button>}
        <div className="ci-sub">{kind}{d?.memberCount ? ' · ' + d.memberCount + (d.channel ? ' subscribers' : ' members') : ''} · {acct}</div>
      </div>
      {err && <div className="err ci-pad">{err}</div>}
      {!d && !err && <div className="ci-pad ci-muted">Loading…</div>}
      {d && <>
        <div className="ci-sec">
          {row('Phone', d.phone, d.phone ? 'tel:' + d.phone.replace(/[^+\d]/g, '') : undefined)}
          {row('Username', d.username, d.link)}
          {row('Email', d.email, d.email ? 'mailto:' + d.email : undefined)}
          {d.link && !d.username && row('Link', d.link.replace(/^https:\/\//, ''), d.link)}
          {d.about && <div className="ci-row"><div className="ci-lb">{chat.isGroup ? 'Description' : 'About'}</div><div className="ci-v ci-about">{d.about}</div></div>}
        </div>
        <div className="ci-sec">
          <div className="ci-h">Stored here</div>
          <div className="ci-media">
            <span>💬 {d.messages} message{d.messages === 1 ? '' : 's'}{d.firstTs ? ' since ' + dayLabel(d.firstTs, true) : ''}</span>
            {media.map(([k, n]) => <span key={k}>{MEDIA_ICON[k as keyof typeof MEDIA_ICON] || '📎'} {n} {(MEDIA_NAME[k] || [k, k])[n === 1 ? 0 : 1]}</span>)}
          </div>
        </div>
        {(d.members?.length || 0) > 0 && <div className="ci-sec">
          <div className="ci-h">{(ui.members as string) || 'Members'} ({d.memberCount || d.members!.length}{d.memberCount && d.memberCount > d.members!.length ? ', ' + d.members!.length + ' shown' : ''})</div>
          {d.members!.length > 12 && <input className="ci-filter" type="search" placeholder="Find a member" value={filter} onChange={e => setFilter(e.target.value)} />}
          <div className="ci-members">
            {members.map((m, i) => (
              <div key={(m.contactId || m.name) + i} className={'ci-m' + (m.contactId ? ' click' : '')} title={m.contactId ? memberTitle : undefined}
                role={m.contactId ? 'button' : undefined} tabIndex={m.contactId ? 0 : undefined}
                onClick={() => pickMember(m)} onKeyDown={e => { if (e.key === 'Enter') pickMember(m); }}>
                <div className="nc-av sm" style={{ background: `hsl(${hue(m.contactId || m.name)} 40% 38%)` }} aria-hidden="true">{initials(m.name)}</div>
                <div className="nc-meta">
                  <div className="nc-name">{m.name}{m.me && email ? ' (you)' : ''}</div>
                  {m.detail && <div className="nc-det">{m.detail}</div>}
                </div>
                {m.admin && <span className="ci-badge">admin</span>}
                {opening === m.contactId && <span className="nc-spin">…</span>}
              </div>
            ))}
          </div>
        </div>}
        {d.note && <div className="ci-pad ci-muted">{d.note}</div>}
      </>}
    </>
  );
}
