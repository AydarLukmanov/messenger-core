import { Linked, hasWebLink } from './Linked';
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, chatURL, msgURL } from '../core/api';
import { chatHasCap, isEmailChat, netName, netUI } from '../core/nets';
import { pluginChatHeaderExtras } from '../core/plugins';
import { Composer } from '../composer/Composer';
import { EmailCard, EmailHeadExtras, useFoldedAttachment } from '../email/EmailView';
import { EmailComposer } from '../email/EmailComposer';
import { MsgSticker } from '../composer/stickers';
import { EmojiPicker } from '../composer/EmojiPicker';
import '../composer/composer.css';
import { LinkPreview, Media, captionOf, richCard } from './Media';
import { emit, errToast, getState, onEvent, openChat, setState, toast, useStore, type Open } from '../core/store';
import type { Chat, Message, Topic } from '../core/types';
import { acctName, clock, copyText, dayKey, dayLabel, editableText, hue, isTouch, shortTime } from '../core/util';
import './chat.css';
import { ChatActionItems } from '../chatlist/ChatRowMenu';
import { Menu as UIMenu } from '../ui';
import { showChatInfo } from '../core/lazy';
import { useMsgActions } from './MessageMenu';
import { LinkedBadge } from '../projects/AskAgent';
import { useChatNav } from './ChatNav';
import { pollCard } from './Poll';
import { deliveryFailed, discardQueued, useConnSync, withQueued } from '../connection/connsync';
import { isOnline } from '../connection/connection';
import { enqueue, isQueued } from '../connection/outbox';
import { enqueueMedia, onMediaSent, useChatUploads } from '../connection/mediaQueue';
import { UploadBubble, UploadQueueBar } from './UploadBubble';
import { ChatAcctStatus } from '../connection/AcctStatus';
import { Hint, NoChatTips } from '../settings/HelpGuide';

/** The main pane in Chats mode: nothing, a forum's topic list, or a chat's messages. */
export function ChatPane() {
  const open = useStore(s => s.open);
  if (!open) return <><div id="head" /><div id="msgs"><div className="empty"><NoChatTips /></div></div></>;
  return open.topic < 0 ? <Topics key={open.key} chat={open.chat} /> : <Messages key={open.key} open={open} />;
}

function Topics({ chat }: { chat: Chat }) {
  const [topics, setTopics] = useState<Topic[] | string | null>(null); // string: error
  useEffect(() => {
    api<Topic[]>(chatURL(chat.id, '/topics')).then(setTopics, e => setTopics('Could not load topics: ' + e.message));
  }, [chat.id]);
  return (
    <>
      <div id="head"><span>{chat.name || chat.id}</span><span className="sub">Topics</span></div>
      <div id="msgs">
        {!Array.isArray(topics) ? <div className="empty">{topics ?? 'Loading topics…'}</div> : <>
          <div className="topics">
            {topics.map(t => (
              <div key={t.id} className="topic" onClick={() => openChat(chat, t.id, t.title)}>
                <div className="row">
                  <span className="name"><span className="ic">{t.pinned ? '📌' : t.closed ? '🔒' : '#'}</span>{t.title}</span>
                  <span className="time">{t.lastTs ? shortTime(t.lastTs) : ''}</span>
                </div>
                <div className="row"><span className="last">{t.lastText}</span>{t.unread > 0 && <span className="badge">{t.unread}</span>}</div>
              </div>
            ))}
          </div>
          {!topics.length && <div className="empty">No topics</div>}
        </>}
      </div>
    </>
  );
}

// ---------- messages ----------

const box = () => document.getElementById('msgs')!;
const atBottom = () => box().scrollHeight - box().scrollTop - box().clientHeight < 80;
const scrollDown = () => { box().scrollTop = box().scrollHeight; };

function Messages({ open }: { open: Open }) {
  const { chat, topic, jump } = open;
  const accounts = useStore(s => s.accounts);
  const [msgs, setMsgs] = useState<Message[] | null>(null); // null: loading
  // your previous visit to this chat (interaction log): a divider shows what came after it
  const [visit, setVisit] = useState(0);
  useEffect(() => {
    // before: this visit is logged a moment later; end: when you left it
    api<{ start?: number; end?: number }>(chatURL(chat.id, '/lastvisit?before=' + (Date.now() - 3000))).then(v => setVisit(v.end || 0), () => {});
  }, []);
  const [older, setOlder] = useState<'' | 'loading' | 'done'>('');
  const [editing, setEditing] = useState<Message | null>(null);
  const [replying, setReplying] = useState<Message | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [rxPick, setRxPick] = useState<string | null>(null); // message id: the full emoji picker for a reaction (WhatsApp)
  const [hl, setHl] = useState(jump?.id);
  const [autoShow, setAutoShow] = useState(''); // a message just sent: show its media right away
  const live = useRef({ msgs, busy: false, done: true, gone: false });
  live.current.msgs = msgs;
  const afterRender = useRef<(() => void) | null>(null); // scroll fix-up for the next render
  const hlTimer = useRef(0);
  const stickBottom = useRef(true);
  const [away, setAway] = useState(false); // scrolled up from the end: show the ↓ button
  const [unseen, setUnseen] = useState(0); // messages that arrived while scrolled up
  const [searching, setSearching] = useState(false);
  const [headMenu, setHeadMenu] = useState<{ x: number; y: number } | null>(null);
  const [drag, setDrag] = useState(false); // a file is dragged over the chat
  const attach = useRef<((f: File) => void) | null>(null); // the composer's "attach this file"
  const putBack = useRef<((text: string, rep: Message | null) => void) | null>(null); // the composer's "rewrite this unsent text"

  useEffect(() => {
    const el = box();
    let prevH = el.clientHeight;
    const ro = new ResizeObserver(() => {
      const h = el.clientHeight;
      if (h > 0 && h < prevH && stickBottom.current) scrollDown();
      prevH = h;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const path = (params: Record<string, string | number | undefined>) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries({ topic: topic || undefined, ...params })) if (v !== undefined) qs.set(k, String(v));
    return chatURL(chat.id, '/messages' + (qs.size ? '?' + qs : ''));
  };

  // older messages load when scrolling up to the top
  const loadOlder = useCallback(async () => {
    const st = live.current, first = st.msgs?.[0];
    if (st.busy || st.done || !first || !box().clientHeight) return; // clientHeight 0: hidden behind the stream
    st.busy = true;
    setOlder('loading');
    const page = await api<Message[]>(path({ before: first.id })).catch(e => { console.warn('older messages:', e); return []; });
    st.busy = false;
    if (st.gone) return;
    if (!page.length) { st.done = true; setOlder('done'); return; }
    const b = box(), h0 = b.scrollHeight, top = b.scrollTop;
    afterRender.current = () => { b.scrollTop = top + b.scrollHeight - h0; if (b.scrollTop < 300) loadOlder(); };
    setOlder('');
    setMsgs(cur => merge(page, cur!));
  }, []);

  useEffect(() => {
    const st = live.current;
    api<Message[]>(path({ around: jump?.ts, aroundId: jump?.ts ? undefined : jump?.id })).then(list => {
      if (st.gone) return;
      st.done = !list.length;
      afterRender.current = () => {
        const target = jump && box().querySelector('.m.hl');
        if (target) target.scrollIntoView({ block: 'center' }); else if (!nav.scrollToUnread()) scrollDown(); // the unread line (ChatNav.tsx)
        stickBottom.current = atBottom();
        if (box().scrollTop < 300) loadOlder(); // short chat: fill the screen
      };
      setMsgs(withQueued(list, chat.id, topic, !!jump)); // + messages waiting for the connection (outbox.ts)
      setTimeout(() => setHl(undefined), 2500);
    }, e => {
      if (st.gone) return;
      errToast()(e);
      setMsgs([]);
    });
    return () => { st.gone = true; };
  }, []);

  useLayoutEffect(() => {
    afterRender.current?.();
    afterRender.current = null;
  }, [msgs]);

  const append = useCallback((m: Message, stick = atBottom()) => {
    if (stick) {
      stickBottom.current = true;
      afterRender.current = scrollDown;
    } else if (!m.fromMe && !live.current.msgs?.some(x => x.id === m.id)) setUnseen(n => n + 1);
    setMsgs(cur => cur && merge(cur, [m]));
  }, []);
  const patch = (id: string, change: (m: Message) => Partial<Message>) =>
    setMsgs(cur => cur && cur.map(m => (m.id === id ? { ...m, ...change(m) } : m)));

  useEffect(() => onEvent(ev => {
    if (ev.type === 'chats' || ev.type === 'status' || ev.type === 'interaction' || ev.type === 'deleted' || ev.type === 'pins' || ev.type === 'upload' || ev.data.chatId !== chat.id) return;
    if (ev.type === 'message') {
      if (topic && (ev.data.topic || 1) !== topic) return;
      if (ev.data.fromMe) { // the echo of a text being sent: it replaces the 🕓 copy (no double while the send call returns)
        const text = (ev.data.text || '').trim();
        setMsgs(cur => {
          const p = cur?.find(x => x.id.startsWith(PENDING) && x.status === SENDING && x.text.trim() === text);
          return p ? cur!.filter(x => x !== p) : cur;
        });
      }
      append(ev.data);
      if (!ev.data.fromMe && document.hasFocus()) api(chatURL(chat.id, '/read'), topic ? { topic } : {}).catch(() => {});
    } else if (ev.type === 'edited') patch(ev.data.id, () => ({ text: ev.data.text, edited: ev.data.edited }));
    else if (ev.type === 'reactions') patch(ev.data.id, () => ({ reactions: ev.data.reactions ?? undefined }));
    else {
      const { ids, maxId = 0, status } = ev.data;
      setMsgs(cur => cur && cur.map(m => (m.fromMe && (ids ? ids.includes(m.id) : +m.id <= maxId) && (m.status || 0) < status ? { ...m, status } : m)));
    }
  }), []);

  const ui = netUI(chat.network);
  const email = isEmailChat(accounts, chat);
  const noReactSuf = ui.noReactSuffix as string | undefined;
  const canReact = chatHasCap(accounts, chat, 'react') && (!noReactSuf || !chat.id.endsWith(noReactSuf));
  const canReply = chatHasCap(accounts, chat, 'reply') && !ui.noReply;
  const editHours = (ui.editHours as number | undefined) || 0;
  const canEdit = useCallback((m: Message) => {
    if (!chatHasCap(accounts, chat, 'edit') || !m.fromMe || m.media === 'sticker' || m.id.startsWith('local-') || m.id.startsWith(PENDING)) return false;
    if (!m.media && /^(📍 Location|👤 Contact|📊 Poll)/u.test(m.text || '')) return false;
    if (!editHours) return true;
    return (ui.savedChat && chat.name === ui.savedChat) || Date.now() / 1000 - m.ts < editHours * 3600;
  }, [accounts, chat, editHours, ui.savedChat]);
  const react = useCallback((m: Message, emoji: string) => {
    api<{ reactions: Message['reactions'] }>(msgURL(m, 'react'), { emoji }).then(r => patch(m.id, () => ({ reactions: r.reactions })), errToast('Reaction: '));
  }, []);
  const jumpForward = useCallback(async (m: Message) => {
    const targetId = m.forwardChatId, targetMsgId = m.forwardMsgId;
    if (!targetId || !targetMsgId) return;
    let target = getState().chats.find(c => c.id === targetId);
    if (!target) {
      target = await api<Chat>(chatURL(targetId)).catch(() => ({
        id: targetId,
        network: chat.network,
        account: chat.account,
        name: m.forward || targetId,
        isGroup: targetId.includes(':ch') || targetId.includes(':c'),
        lastText: '',
        lastTs: 0,
        unread: 0,
      }));
    }
    const back = () => openChat(chat, topic, open.topicTitle, { ts: m.ts, id: m.id, backLabel: jump?.backLabel, back: jump?.back });
    openChat(target, 0, undefined, { id: targetMsgId, backLabel: 'Back to ' + (chat.name || chat.id), back });
  }, [chat, topic, open.topicTitle, jump]);
  // the first right-click also dismisses the "right-click a message" tip, and the list's scroll that follows must not close the menu
  const menuAt = useRef(0);
  const openMenu = useCallback((id: string, x: number, y: number) => { menuAt.current = performance.now(); setMenu({ id, x, y }); }, []);
  const startReply = useCallback((m: Message) => { setEditing(null); setReplying(m); }, []);
  const startEdit = useCallback((m: Message) => { setReplying(null); setEditing(m); }, []);
  /** Scrolls to a message already on screen and flashes it; false when it isn't loaded. */
  const scrollToMsg = useCallback((id: string) => {
    const el = box().querySelector(`[data-mid="${CSS.escape(id)}"]`);
    if (!el) return false;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setHl(id);
    clearTimeout(hlTimer.current);
    hlTimer.current = window.setTimeout(() => setHl(undefined), 2500);
    return true;
  }, []);
  const jumpReply = useCallback((m: Message) => {
    const targetId = m.replyToId;
    if (!targetId || scrollToMsg(targetId)) return;
    const back = () => openChat(chat, topic, open.topicTitle, { ts: m.ts, id: m.id, backLabel: jump?.backLabel, back: jump?.back });
    nav.jumpTo(targetId, { label: 'Back to message', fn: back }); // checks that it still exists (ChatNav.tsx)
  }, [chat, topic, open.topicTitle, jump]);

  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
      // Esc belongs to what is on top: the image viewer, the nav drawer (App.tsx), an account card, or another view (this pane stays mounted)
      const s = getState();
      if (s.mode !== 'chats' || s.viewer || s.navOpen || document.querySelector('#modal.show, #jump')) return;
      if (menu) setMenu(null); else if (headMenu) setHeadMenu(null); else if (searching) setSearching(false); else if (editing) setEditing(null); else setReplying(null);
    };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [menu, headMenu, searching, editing]);

  // sending text: the message shows at once (🕓), then becomes the real one, or "Not sent · Retry"
  const deliver = useCallback((tmp: Message) => {
    api<Message>(chatURL(chat.id, '/send'), { text: tmp.text, topic, replyTo: tmp.replyToId || undefined }).then(m => {
      setMsgs(cur => {
        if (!cur) return cur;
        const rest = cur.filter(x => x.id !== tmp.id);
        return m.chatId !== chat.id || rest.some(x => x.id === m.id) ? rest : merge(rest, [m]);
      });
    }, e => {
      if (deliveryFailed(tmp, e)) { patch(tmp.id, () => ({})); return; } // unreachable: queued (re-render: shows Edit / Discard); chat left: kept as draft (connsync.ts)
      patch(tmp.id, () => ({ status: FAILED }));
      toast('Send failed: ' + (e as Error).message);
    });
  }, [chat.id, topic]);
  const sendText = useCallback((text: string, rep: Message | null) => {
    const tmp: Message = {
      chatId: chat.id, id: PENDING + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), sender: '', fromMe: true, text,
      ts: Math.floor(Date.now() / 1000), status: SENDING, topic: topic || undefined,
      replyToId: rep?.id, replySender: rep ? (rep.fromMe ? 'You' : rep.sender) : undefined, replyText: rep?.text.slice(0, 240),
    };
    append(tmp, true);
    if (isOnline()) deliver(tmp); else enqueue(tmp); // offline: sent on reconnect (outbox.ts)
  }, [chat.id, topic]);
  const retry = useCallback((m: Message) => { patch(m.id, () => ({ status: SENDING })); deliver(m); }, [deliver]);
  const discard = useCallback((m: Message) => { discardQueued(m); setMsgs(cur => cur && cur.filter(x => x.id !== m.id)); }, []);
  // 🕓 waiting / Not sent → Edit: take it out (it won't be sent) and put its text back into the box to rewrite
  const rewrite = useCallback((m: Message) => {
    discard(m);
    const rep = m.replyToId ? live.current.msgs?.find(x => x.id === m.replyToId) ?? null : null;
    putBack.current?.(m.text, rep);
  }, [discard]);
  const uploads = useChatUploads(chat.id, topic);
  const sendMedia = useCallback((items: File[], isPhoto: (f: File) => boolean, caption: string, rep: Message | null) => {
    enqueueMedia(chat, topic, items, isPhoto, caption, rep);
    stickBottom.current = true;
    requestAnimationFrame(scrollDown);
  }, [chat, topic]);
  useEffect(() => onMediaSent(m => {
    if (m.chatId === chat.id && (!topic || (m.topic || 1) === topic)) {
      append(m, true);
      if (m.media && m.media !== 'document') setAutoShow(m.id);
    }
  }), [chat.id, topic, append]);
  useLayoutEffect(() => {
    if (uploads.length && stickBottom.current) scrollDown();
  }, [uploads.length]);
  useConnSync(chat, topic, !!jump, msgs, setMsgs, () => path({})); // outbox, catch-up after reconnect, unsent → draft
  const acts = useMsgActions(chat, msgs, setMsgs); // Forward / Select / Delete (MessageMenu.tsx)
  const nav = useChatNav(open, msgs, setMsgs, scrollToMsg); // pinned bar, @ mentions, unread line, jump to date, newer pages (ChatNav.tsx)

  const latest = () => openChat(chat, topic, open.topicTitle);
  const toBottom = () => {
    // opened at an older message (search, a reply, the stream): newer ones may not be loaded, so reload the end
    if (jump) return latest();
    box().scrollTo({ top: box().scrollHeight, behavior: 'smooth' });
    setUnseen(0);
  };
  const pickResult = useCallback((m: Message) => {
    if (isTouch.matches) setSearching(false);
    if (scrollToMsg(m.id)) return;
    openChat(chat, topic, open.topicTitle, { id: m.id, ts: m.ts, backLabel: 'Back to latest messages', back: () => openChat(chat, topic, open.topicTitle) });
  }, [chat, topic, open.topicTitle]);
  const copyLink = () => copyText(location.origin + '/chat/' + encodeURIComponent(chat.id) + (topic > 0 ? '?topic=' + topic : ''))
    .then(() => toast('Link copied'), errToast());
  const dropFile = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files') || readOnly) return;
    e.preventDefault();
    if (e.type === 'drop') {
      setDrag(false);
      for (const f of e.dataTransfer.files) attach.current?.(f); // all of them (the composer keeps up to 10)
    } else if (e.type === 'dragleave') {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrag(false);
    } else setDrag(true);
  };

  const menuMsg = menu && msgs?.find(m => m.id === menu.id);
  const roSuf = ui.readOnlySuffix as string | undefined;
  const readOnly = !!roSuf && chat.id.endsWith(roSuf);
  return (
    <>
      <div id="head">
        {jump && <button className="back" title={jump.backLabel || 'Back to stream'} onClick={() => (jump.back ? jump.back() : setState({ mode: 'stream' }))}>‹</button>}
        {topic > 0 && <button className="back" title="All topics" onClick={() => openChat(chat)}>‹</button>}
        <span className="ci-open" role="button" tabIndex={0} title="Chat info" onClick={() => showChatInfo(chat)}
          onKeyDown={e => { if (e.key === 'Enter') showChatInfo(chat); }}>{chat.name || chat.id}</span>
        <span className="sub">{topic > 0 ? '› ' + open.topicTitle : acctName(accounts, accounts.find(a => a.id === chat.account)) || netName(chat.network)}</span>
        {pluginChatHeaderExtras().map((Extra, i) => <Extra key={i} chat={chat} />)}
        {email && <EmailHeadExtras chat={chat} />}
        <span className="hacts">
          <button type="button" className={'hact' + (searching ? ' on' : '')} title="Search in this chat (↑↓ choose, Enter jumps, Esc closes)" aria-label="Search in this chat"
            aria-pressed={searching} onClick={() => setSearching(s => !s)}>🔍</button>
          <button type="button" className="hact" title="More: mark unread, mute, pin, archive, copy link, delete" aria-label="More chat actions" aria-haspopup="menu"
            onMouseDown={e => { if (headMenu) e.stopPropagation(); }} onTouchStart={e => { if (headMenu) e.stopPropagation(); }}
            onClick={e => { const r = e.currentTarget.getBoundingClientRect(); setHeadMenu(headMenu ? null : { x: r.right - 200, y: r.bottom + 4 }); }}>⋯</button>
        </span>
      </div>
      <ChatAcctStatus chat={chat} />
      {searching && <div className="cv-anchor"><ChatSearch chat={chat} topic={topic} onPick={pickResult} onClose={() => setSearching(false)} /></div>}
      {nav.bar}
      {headMenu && <Popup at={headMenu} close={() => setHeadMenu(null)}>
        {[
          ['🔍  Search in chat', () => setSearching(true)],
          ['⧉  Copy link to chat', copyLink],
        ].map(([label, fn]) => (
          <button key={label as string} type="button" className="it" role="menuitem" onClick={() => { setHeadMenu(null); (fn as () => void)(); }}>{label as string}</button>
        ))}
        {nav.headItems(() => setHeadMenu(null))}
        <ChatActionItems chat={chat} close={() => setHeadMenu(null)} />
      </Popup>}
      <div id="msgs" className={drag ? 'cv-drop' : undefined} onClickCapture={acts.onClickCapture} onDragEnter={dropFile} onDragOver={dropFile} onDragLeave={dropFile} onDrop={dropFile}
        onScroll={e => {
          stickBottom.current = atBottom();
          setAway(!stickBottom.current);
          if (stickBottom.current) setUnseen(0);
          if (e.currentTarget.scrollTop < 300) loadOlder();
          if (e.currentTarget.scrollHeight - e.currentTarget.scrollTop - e.currentTarget.clientHeight < 300) nav.loadNewer();
          if (performance.now() - menuAt.current > 300) setMenu(null);
        }}
        onClick={e => {
          if (!isTouch.matches || getSelection()?.toString()) return;
          if ((e.target as Element).closest('button, a, video, audio, img, iframe, input, textarea')) return;
          const active = document.activeElement as HTMLElement | null;
          if (active?.closest('#compose')) active.blur();
        }}>
        {older && <div className="older">{older === 'loading' ? 'Loading older messages…' : 'No older messages'}</div>}
        {!msgs ? <div className="empty">Loading…</div> : !msgs.length && <div className="empty">No messages stored yet</div>}
        {msgs?.map((m, i) => (
          <Fragment key={m.id}>
            {(!i || dayKey(msgs[i - 1].ts) !== dayKey(m.ts)) && <div className="day" title="Jump to date" onClick={nav.pickDate}>{dayLabel(m.ts)}</div>}
            {visit > 0 && i > 0 && m.ts * 1000 > visit && msgs[i - 1].ts * 1000 <= visit &&
              <div className="lastvisit" title={new Date(visit).toLocaleString()}><span>your last visit · {ago(visit)}</span></div>}
            {nav.separator(m)}
            <Msg m={m} group={chat.isGroup} showOwnAuthor={!!ui.editHours} chatName={chat.name} email={email}
              cls={(m.id === editing?.id ? ' editing' : '') + (m.id === replying?.id ? ' replying' : '') + (m.id === hl ? ' hl' : '') + acts.cls(m.id)}
              autoShow={m.id === autoShow} canReact={canReact} onMenu={!readOnly && !acts.selecting && !m.id.startsWith(PENDING) ? openMenu : undefined}
              onReply={!readOnly && canReply && !m.id.startsWith(PENDING) ? startReply : undefined} onReact={react} onJump={jumpForward} onJumpReply={jumpReply}
              queued={m.status === SENDING && m.id.startsWith(PENDING) && isQueued(m.id)} onRetry={retry} onDiscard={discard} onRewrite={rewrite} />
          </Fragment>
        ))}
        {!jump && uploads.map((u, idx) => (
          <UploadBubble key={u.id} u={u} queueIndex={idx + 1} queueTotal={uploads.length} />
        ))}
        {nav.newerNote}
        {!!msgs?.length && !readOnly && <Hint id="msgmenu" />}
      </div>
      {nav.floating}
      {(away || unseen > 0 || !!jump) && msgs && msgs.length > 0 && (
        <div className="cv-anchor bottom">
          <button type="button" className="cv-down" onClick={toBottom}
            title={jump ? 'Go to the latest messages' : 'Scroll to the latest message'} aria-label="Scroll to the latest message">
            ↓{unseen > 0 && <span className="n">{unseen > 99 ? '99+' : unseen}</span>}
          </button>
        </div>
      )}
      {menuMsg && <Menu m={menuMsg} at={menu} network={chat.network} canReact={canReact} close={() => setMenu(null)}
        onReply={!readOnly && canReply ? () => startReply(menuMsg) : undefined}
        onReact={e => react(menuMsg, e)} onEdit={canEdit(menuMsg) ? () => startEdit(menuMsg) : undefined}
        onJump={menuMsg.forwardChatId && menuMsg.forwardMsgId ? () => jumpForward(menuMsg) : undefined}
        onPickAny={() => setRxPick(menuMsg.id)}
        extra={<>{nav.items(menuMsg, () => setMenu(null))}{acts.items(menuMsg, () => setMenu(null))}</>} />}
      {rxPick && (() => {
        const m = msgs?.find(x => x.id === rxPick);
        return m && <div className="rx-pick"><EmojiPicker onPick={e => { setRxPick(null); react(m, e); }} onClose={() => setRxPick(null)} /></div>;
      })()}
      {acts.ui}
      {nav.layer}
      {!readOnly && email && <EmailComposer chat={chat} replying={replying} setReplying={setReplying} sendText={sendText} attach={attach}
        onSent={m => { if (m.chatId === chat.id) append(m, true); }} />}
      {!readOnly && !email && <UploadQueueBar uploads={uploads} chatId={chat.id} topic={topic} />}
      {!readOnly && !email && <Composer chat={chat} topic={topic} editing={editing} setEditing={setEditing}
        replying={replying} setReplying={setReplying}
        lastEditable={() => msgs?.findLast(canEdit)} sendText={ui.noOptimistic ? undefined : sendText}
        sendMedia={ui.noOptimistic ? undefined : sendMedia} attach={attach} putBack={putBack}
        onSent={m => { if (m.chatId === chat.id) { append(m, true); if (m.media && m.media !== 'document') setAutoShow(m.id); } }}
        onEdited={d => emit({ type: 'edited', data: d })} />}
    </>
  );
}

/** a then b without messages b repeats; both are in time order */
function merge(a: Message[], b: Message[]) {
  const seen = new Set(a.map(m => m.id));
  return [...a, ...b.filter(m => !seen.has(m.id))];
}

interface MsgProps {
  m: Message;
  group: boolean;
  showOwnAuthor: boolean;
  chatName: string;
  email?: boolean; // gmail: show the email itself instead of its plain-text summary
  cls: string;
  autoShow: boolean;
  canReact: boolean;
  onMenu?: (id: string, x: number, y: number) => void;
  onReply?: (m: Message) => void;
  onReact: (m: Message, emoji: string) => void;
  onJump: (m: Message) => void;
  onJumpReply: (m: Message) => void;
  onRetry: (m: Message) => void;
  onDiscard: (m: Message) => void;
  onRewrite: (m: Message) => void;
  queued?: boolean; // 🕓 waiting in the outbox for the connection (outbox.ts): can still be edited or discarded
}
const Msg = memo(function Msg({ m, group, showOwnAuthor, chatName, email, cls, autoShow, canReact, onMenu, onReply, onReact, onJump, onJumpReply, onRetry, onDiscard, onRewrite, queued }: MsgProps) {
  const pending = m.id.startsWith(PENDING);
  const asEmail = email && !m.media && !m.id.startsWith('local-') && !pending;
  const sticker = m.media === 'sticker', status = m.fromMe ? m.status || 0 : 0;
  // touch: hold a message for the menu (iOS Safari has no long-press contextmenu)
  const hold = useRef({ timer: 0, fired: false, x: 0, y: 0 }).current;
  const touch = onMenu && {
    onTouchStart: (e: React.TouchEvent) => {
      const p = e.touches[0];
      Object.assign(hold, { x: p.clientX, y: p.clientY, fired: false });
      clearTimeout(hold.timer);
      hold.timer = window.setTimeout(() => { hold.fired = true; navigator.vibrate?.(10); onMenu(m.id, hold.x, hold.y); }, 450);
    },
    onTouchMove: (e: React.TouchEvent) => { const p = e.touches[0]; if (Math.abs(p.clientX - hold.x) + Math.abs(p.clientY - hold.y) > 10) clearTimeout(hold.timer); },
    onTouchEnd: (e: React.TouchEvent) => { clearTimeout(hold.timer); if (hold.fired) e.preventDefault(); },
    onTouchCancel: () => clearTimeout(hold.timer),
    onContextMenu: (e: React.MouseEvent) => { if (getSelection()?.toString()) return; e.preventDefault(); onMenu(m.id, e.clientX, e.clientY); },
  };
  const foldedAtt = useFoldedAttachment(email, m); // shown inside its email's card (EmailView.tsx)
  const replyWho = m.replySender || (!group ? chatName : '') || 'Message';
  const author = group && (showOwnAuthor ? (m.fromMe ? 'You' : m.sender || 'Unknown sender') : !m.fromMe && m.sender);
  if (foldedAtt) return null;
  return (
    <div data-mid={m.id} className={'m' + (m.fromMe ? ' me' : '') + (sticker ? ' stk' : '') + (asEmail ? ' email' : '') + cls} {...touch}>
      {author && <div className="s" style={{ color: `hsl(${hue(author)} 70% var(--name-l))` }}>{author}</div>}
      {(m.replyToId || m.replyText) && (
        <button type="button" className="q" disabled={!m.replyToId} title={m.replyToId ? 'Jump to quoted message' : undefined}
          onClick={m.replyToId ? () => onJumpReply(m) : undefined}>
          <span className="qs">{replyWho}</span>
          <span className="qt">{m.replyText || 'Original message'}</span>
        </button>
      )}
      {m.forward && (m.forwardChatId && m.forwardMsgId
        ? <button type="button" className="fwd" title="Jump to original message" onClick={() => onJump(m)}>↪ Forwarded from {m.forward} ↗</button>
        : <div className="fwd">↪ Forwarded from {m.forward}</div>)}
      {sticker ? <><MsgSticker m={m} />{hasWebLink(m.text) && <Linked text={m.text} />}</> : asEmail ? <EmailCard m={m} LinkText={Linked} /> : <>{pollCard(m) ?? richCard(m) ?? <Linked text={captionOf(m)} chatId={m.chatId} />}{m.media ? <Media m={m} autoShow={autoShow} /> : !pending && <LinkPreview text={m.text} />}</>}
      {m.reactions?.length ? (
        <div className={'rx' + (canReact ? ' click' : '')}>
          {m.reactions.map(r => (
            <span key={r.emoji} className={r.mine ? 'mine' : ''} title={r.mine ? 'You reacted' + (canReact ? ' (click to remove)' : '') : ''}
              onClick={canReact && r.emoji !== '✨' && r.emoji !== '⭐' ? () => onReact(m, r.emoji) : undefined}>
              {r.emoji + (r.count > 1 ? ' ' + r.count : '')}
            </span>
          ))}
        </div>
      ) : null}
      <div className="t" title={new Date(m.ts * 1000).toLocaleString()}>
        {!pending && <LinkedBadge m={m} />}
        {m.edited && <span className="ed">edited</span>}
        {clock(m.ts)}
        {status > 0 && <span className={'tick' + (status >= 3 ? ' read' : '')} title={['', 'Sent', 'Delivered', 'Read'][status]}>{status >= 2 ? '✓✓' : '✓'}</span>}
        {status === SENDING && <span className="tick" title={queued ? 'Waiting for the connection: sent when it is back' : 'Sending…'} aria-label="Sending">🕓</span>}
      </div>
      {status === FAILED && (
        <div className="cv-failed" role="alert">
          <span>⚠ Not sent</span>
          <button type="button" onClick={() => onRetry(m)}>Retry</button>
          <button type="button" title="Take it back into the message box to rewrite it" onClick={() => onRewrite(m)}>Edit</button>
          <button type="button" title="Drop it: it will not be sent" onClick={() => onDiscard(m)}>Discard</button>
        </div>
      )}
      {queued && (
        <div className="cv-failed cv-queued">
          <span>🕓 Waiting for connection</span>
          <button type="button" title="Take it back into the message box to rewrite it (it will not be sent as is)" onClick={() => onRewrite(m)}>Edit</button>
          <button type="button" title="Drop it: it will not be sent" onClick={() => onDiscard(m)}>Discard</button>
        </div>
      )}
      {(onReply || onMenu) && (
        <div className="acts">
          {onReply && <button type="button" className="act" title="Reply (Esc cancels)" onClick={() => onReply(m)}>↩</button>}
          {onMenu && <button type="button" className="act" title={canReact ? 'React / more (or right-click the message)' : 'More (or right-click the message)'}
            onClick={e => { const r = e.currentTarget.getBoundingClientRect(); onMenu(m.id, r.left, r.bottom + 4); }}>{canReact ? '☺' : '⋯'}</button>}
        </div>
      )}
    </div>
  );
});

// ---------- message menu: reactions, Edit, Copy text ----------

const DEFAULT_QUICK = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

interface MenuProps {
  m: Message;
  at: { x: number; y: number };
  network: string;
  canReact: boolean;
  close: () => void;
  onReply?: () => void;
  onReact: (emoji: string) => void;
  onEdit?: () => void;
  onJump?: () => void;
  onPickAny?: () => void; // ⌄ on networks that take any emoji: open the full emoji picker
  extra?: React.ReactNode; // Forward / Select / Delete (MessageMenu.tsx)
}
const mineSet = (m: Message) => new Set(m.reactions?.filter(r => r.mine).map(r => r.emoji));

/** A small floating menu at a point (ui/Menu: kept on screen; closes on Esc, outside click, resize). */
function Popup({ at, close, children }: { at: { x: number; y: number }; close: () => void; children: React.ReactNode; refit?: unknown }) {
  return <UIMenu at={at} onClose={close} id="ctx" className="">{children}</UIMenu>;
}

function Menu({ m, at, network, canReact, close, onReply, onReact, onEdit, onJump, onPickAny, extra }: MenuProps) {
  const [all, setAll] = useState(false);
  const rx = netUI(network).reactions as { quick?: string[]; more?: string[] | 'any' } | undefined;
  const quick = rx?.quick || DEFAULT_QUICK;
  const more = rx?.more ?? null;
  const list = all && Array.isArray(more) ? more : quick;
  // own reactions outside the quick row (e.g. picked from the full picker) show first, so a tap takes them back
  const shownRx = all ? list : [...[...mineSet(m)].filter(e => !list.includes(e)), ...list];
  const mine = mineSet(m);
  const item = (label: string, fn: () => void) => <button type="button" className="it" role="menuitem" onClick={() => { close(); fn(); }}>{label}</button>;
  return (
    <Popup at={at} close={close} refit={all}>
      {canReact && (
        <div className={'qr' + (all ? ' all' : '')}>
          {shownRx.map(e => (
            <button key={e} type="button" className={mine.has(e) ? 'mine' : ''} aria-label={'React ' + e} onClick={() => { close(); onReact(e); }}>{e}</button>
          ))}
          {!all && more === 'any' && onPickAny && <button type="button" className="more" title="Any emoji" onClick={() => { close(); onPickAny(); }}>⌄</button>}
          {!all && Array.isArray(more) && <button type="button" className="more" title="More reactions" onClick={() => setAll(true)}>⌄</button>}
        </div>
      )}
      {onReply && item('↩  Reply', onReply)}
      {onJump && item('↗  Go to original', onJump)}
      {onEdit && item('✎  Edit', onEdit)}
      {m.text && item('⧉  Copy text', () => copyText(editableText(m) || m.text).then(() => toast('Copied'), errToast()))}
      {extra}
    </Popup>
  );
}

// ---------- local-only states of a message being sent ----------

const PENDING = 'pending-', SENDING = -1, FAILED = -2;

// ---------- search within the chat (stored messages) ----------

function ChatSearch({ chat, topic, onPick, onClose }: { chat: Chat; topic: number; onPick: (m: Message) => void; onClose: () => void }) {
  const [q, setQ] = useState('');
  const [res, setRes] = useState<Message[] | string | null>(null); // null: nothing searched; string: error or "searching"
  const [sel, setSel] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const t = q.trim();
    if (!t) { setRes(null); return; }
    let gone = false;
    const timer = setTimeout(() => {
      setRes('Searching…');
      const qs = new URLSearchParams({ q: t });
      if (topic > 0) qs.set('topic', String(topic));
      api<Message[]>(chatURL(chat.id, '/messages?' + qs)).then(
        l => { if (!gone) { setRes((l || []).slice().reverse()); setSel(0); } }, // newest first
        e => { if (!gone) setRes('Search failed: ' + e.message); });
    }, 250);
    return () => { gone = true; clearTimeout(timer); };
  }, [q]);
  useEffect(() => { list.current?.querySelector('.sel')?.scrollIntoView({ block: 'nearest' }); }, [sel]);
  const hits = Array.isArray(res) ? res : [];
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.stopPropagation(); e.nativeEvent.stopImmediatePropagation(); onClose(); }
    else if (e.key === 'ArrowDown' && hits.length) { e.preventDefault(); setSel(i => Math.min(hits.length - 1, i + 1)); }
    else if (e.key === 'ArrowUp' && hits.length) { e.preventDefault(); setSel(i => Math.max(0, i - 1)); }
    else if (e.key === 'Enter' && hits[sel]) { e.preventDefault(); onPick(hits[sel]); }
  };
  const t = q.trim().toLowerCase();
  const snippet = (text: string) => {
    const i = text.toLowerCase().indexOf(t);
    if (i < 0) return text.slice(0, 120);
    const from = Math.max(0, i - 40);
    return <>{from > 0 && '…'}{text.slice(from, i)}<mark>{text.slice(i, i + t.length)}</mark>{text.slice(i + t.length, i + t.length + 100)}</>;
  };
  return (
    <div className="cv-search">
      <div className="bar">
        <input type="search" autoFocus enterKeyHint="search" placeholder="Search in this chat" aria-label="Search in this chat"
          value={q} onChange={e => setQ(e.target.value)} onKeyDown={onKey} />
        <span className="n">{Array.isArray(res) ? (res.length >= 100 ? '100+' : res.length) + (res.length === 1 ? ' result' : ' results') : ''}</span>
        <button type="button" className="x" title="Close search (Esc)" aria-label="Close search" onClick={onClose}>✕</button>
      </div>
      {res !== null && (
        <div className="hits" ref={list} role="listbox">
          {typeof res === 'string' ? <div className="note">{res}</div>
            : !res.length ? <div className="note">No messages found (searches the messages stored in this app)</div>
              : res.map((m, i) => (
                <button key={m.id} type="button" role="option" aria-selected={i === sel} className={'hit' + (i === sel ? ' sel' : '')}
                  onMouseEnter={() => setSel(i)} onClick={() => onPick(m)}>
                  <span className="top"><b>{m.fromMe ? 'You' : m.sender || chat.name}</b><span>{dayKey(m.ts) === dayKey(Date.now() / 1000) ? clock(m.ts) : dayLabel(m.ts) + ' ' + clock(m.ts)}</span></span>
                  <span className="txt">{snippet(m.text)}</span>
                </button>
              ))}
        </div>
      )}
    </div>
  );
}

/** "5m ago", "3h ago", "2d ago" (ms timestamp). */
function ago(ts: number) {
  const m = Math.max(0, Math.round((Date.now() - ts) / 60000));
  return m < 1 ? 'just now' : m < 60 ? m + 'm ago' : m < 1440 ? Math.round(m / 60) + 'h ago' : Math.round(m / 1440) + 'd ago';
}
