// The message box under a chat: send, edit, reply, drafts, attachments, emoji, stickers, voice.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, chatURL, msgURL, postForm } from '../core/api';
import { isKeyboardOpen } from '../phone/keyboard';
import { MOD_KEY, getPrefs, isSendKey, sendHint } from '../core/prefs';
import { StickerPicker } from './stickers';
import { chatHasCap, isEmailChat, netName, netUI } from '../core/nets';
import { toast, useStore } from '../core/store';
import type { Chat, Message } from '../core/types';
import { editableText, isTouch } from '../core/util';
import { Attachments, MAX_ATTACH } from './Attachments';
import { EmojiPicker } from './EmojiPicker';
import { applyFormat, canFormat, FORMAT_LABEL, formatKey, formatShortcut, formatsOf } from './formatting';
import type { Fmt } from './formatting';
import { useMentions } from '../chat/Mentions';
import { canVoice, VoiceRecorder } from './VoiceRecorder';
import { GPTDictation, unlockAudio } from '../voice/voice';
import type { VoiceState } from '../voice/voice';
import './composer.css';

type Edited = { chatId: string; id: string; text: string; edited: boolean };
interface Props {
  chat: Chat;
  topic: number;
  editing: Message | null; // edit mode: the box edits this sent message instead of sending a new one
  setEditing: (m: Message | null) => void;
  replying: Message | null; // reply mode: the next sent message quotes this one
  setReplying: (m: Message | null) => void;
  lastEditable: () => Message | undefined;
  onSent: (m: Message) => void;
  onEdited: (d: Edited) => void;
  /** sends a text message (shown at once, with retry on failure); without it the composer sends itself */
  sendText?: (text: string, replyTo: Message | null) => void;
  /** sends attached photos/files via the persistent upload queue (shown in-chat with live progress) */
  sendMedia?: (files: File[], isPhoto: (f: File) => boolean, caption: string, replyTo: Message | null) => void;
  /** set by the composer: attach a file dropped elsewhere (on the messages) */
  attach?: React.MutableRefObject<((f: File) => void) | null>;
  /** set by the composer: put an unsent message's text back into the box to rewrite it (🕓 / Not sent → Edit) */
  putBack?: React.MutableRefObject<((text: string, rep: Message | null) => void) | null>;
}

// unsent text per chat (and forum topic), kept across chat switches and reloads
const draftKey = (chatId: string, topic: number) => 'draft:' + chatId + (topic > 0 ? ':' + topic : '');
const loadDraft = (k: string) => { try { return localStorage.getItem(k) || ''; } catch { return ''; } };
const saveDraft = (k: string, v: string) => { try { if (v.trim()) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch { /* private mode */ } };

export function Composer({ chat, topic, editing, setEditing, replying, setReplying, lastEditable, onSent, onEdited, sendText, sendMedia, attach, putBack }: Props) {
  const draft = draftKey(chat.id, topic);
  const [text, setText] = useState(() => loadDraft(draft));
  const [files, setFiles] = useState<File[]>([]); // pictures and files waiting to be sent (Attachments.tsx)
  const [stickers, setStickers] = useState(false);
  const [emoji, setEmoji] = useState(false);
  const [recording, setRecording] = useState(false); // VoiceRecorder.tsx
  const [hasSel, setHasSel] = useState(false); // text selected: show the formatting bar
  // 🗣 dictation (ChatGPT speech → text, voice.ts GPTDictation): the words go into the box as they are heard
  const [dict, setDict] = useState<VoiceState>('off');
  const dictRef = useRef<GPTDictation | null>(null);
  useEffect(() => () => dictRef.current?.stop(), []);
  const toggleDictation = () => {
    unlockAudio(); // inside the tap (iOS)
    if (dictRef.current) { dictRef.current.stop(); return; }
    const el = input.current;
    const base = el ? el.value : text;
    const join = (t: string) => !t ? base : base && !/\s$/.test(base) ? base + ' ' + t : base + t;
    const d: GPTDictation = new GPTDictation(
      t => { setText(join(t)); requestAnimationFrame(() => { const i = input.current; if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); } }); },
      (s, info) => { setDict(s); if (s === 'error') toast('🗣 ' + info); if ((s === 'off' || s === 'error') && dictRef.current === d) dictRef.current = null; },
      t => setText(join(t)));
    d.source = 'composer';
    dictRef.current = d;
    void d.start();
  };
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const retry = useRef<string | null>(null); // text of an edit that failed, to put back
  const focus = () => input.current?.focus();

  useEffect(() => { if (!isTouch.matches) focus(); }, []);
  useLayoutEffect(() => { // grow with the text
    const t = input.current!;
    t.style.height = '';
    if (text) t.style.height = Math.min(t.scrollHeight, 160) + 'px';
  }, [text]);
  // not on the render an edit ends: the box still holds the edited message's text then, not the draft
  const wasEditing = useRef(false);
  useEffect(() => { if (!editing && !wasEditing.current) saveDraft(draft, text); wasEditing.current = !!editing; }, [text, editing]);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; if (!editing) return; } // keep the draft loaded on mount
    setText(editing ? retry.current ?? editableText(editing) : loadDraft(draft));
    retry.current = null;
    if (editing) { setFiles([]); focus(); document.querySelector('.m.editing')?.scrollIntoView({ block: 'nearest' }); }
  }, [editing]);
  useEffect(() => {
    if (replying) focus();
  }, [replying]);

  const send = async () => {
    const body = text.trim(), items = files, rep = replying, url = chatURL(chat.id, '/send');
    if (!body && !items.length) return;
    const keepFocus = document.activeElement === input.current || isKeyboardOpen();
    dictRef.current?.cancel(); dictRef.current = null; // sending ends 🗣 dictation: later words must not refill the box
    setText('');
    setFiles([]);
    setReplying(null);
    if (keepFocus) focus();
    if (!items.length && sendText) return sendText(body, rep);
    if (items.length && sendMedia) return sendMedia(items, isPhoto, body, rep);
    let i = 0; // files sent so far: on failure the rest go back into the box
    try {
      if (!items.length) return onSent(await api<Message>(url, { text: body, topic, replyTo: rep?.id || undefined }));
      for (; i < items.length; i++) {
        const f = items[i];
        toast(items.length > 1 ? `Sending ${i + 1} of ${items.length}…` : isPhoto(f) ? 'Sending picture…' : 'Sending file…');
        const form = new FormData();
        if (isPhoto(f)) form.append('image', f, f.name);
        else form.append('file', f, f.name);
        form.append('text', i === 0 ? body : ''); form.append('topic', String(topic)); // the text is the first file's caption
        if (i === 0 && rep?.id) form.append('replyTo', rep.id);
        onSent(await postForm<Message>(url, form));
      }
      toast('');
    } catch (e) {
      if (i === 0) { setText(body); setReplying(rep); }
      setFiles(items.slice(i));
      toast('Send failed' + (items.length > 1 ? ` (${i} of ${items.length} sent)` : '') + ': ' + (e as Error).message);
    }
  };
  const saveEdit = async (m: Message) => {
    const body = text.trim();
    if (!body && !m.media) return toast("Message can't be empty");
    setEditing(null);
    if (body === editableText(m)) return;
    try { onEdited(await api<Edited>(msgURL(m, 'edit'), { text: body })); }
    catch (e) {
      toast('Edit failed: ' + (e as Error).message);
      retry.current = body;
      setEditing(m);
    }
  };
  const submit = () => (editing ? saveEdit(editing) : send());

  const mentions = useMentions(chat, input, text, setText); // @name autocomplete in groups (Mentions.tsx)
  const format = (f: Fmt) => {
    const t = input.current;
    const r = t && applyFormat(t, chat.network, f);
    if (!r || !t) return;
    setText(r.text);
    requestAnimationFrame(() => { t.focus(); t.setSelectionRange(r.start, r.end); setHasSel(r.end > r.start); });
  };
  const insertText = (s: string) => { // at the caret (emoji picker)
    const t = input.current;
    const a = t?.selectionStart ?? text.length, b = t?.selectionEnd ?? text.length;
    setText(text.slice(0, a) + s + text.slice(b));
    requestAnimationFrame(() => { if (t) { if (!isTouch.matches) t.focus(); t.setSelectionRange(a + s.length, a + s.length); } });
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (mentions.onKeyDown(e)) return;
    const f = formatKey(e, chat.network);
    if (f) { e.preventDefault(); format(f); return; }
    if (e.key === 'ArrowUp' && !text && !editing) {
      const last = lastEditable();
      if (last) { e.preventDefault(); setEditing(last); }
    } else if (isSendKey(e)) { e.preventDefault(); submit(); }
  };
  const accounts = useStore(s => s.accounts);
  const ui = netUI(chat.network);
  const email = isEmailChat(accounts, chat);
  const canEdit = chatHasCap(accounts, chat, 'edit');
  const canImage = chatHasCap(accounts, chat, 'images');
  const anyFile = chatHasCap(accounts, chat, 'files');
  const canStickers = chatHasCap(accounts, chat, 'stickers');
  const imageTypes = (ui.imageTypes as string) || 'image/*';
  const jpegPngOnly = imageTypes === 'image/jpeg,image/png';
  /** Sent as a picture (photo) rather than as a file. */
  const isPhoto = (f: File) => jpegPngOnly ? /^image\/(jpeg|png)$/.test(f.type) : /^image\/(jpeg|png|gif|webp)$/.test(f.type);
  /** Takes pasted, dropped or picked files into the box (sent with the next Send). */
  const acceptFiles = (list: File[]) => {
    if (editing) return toast('Finish editing first');
    if (recording) return;
    const ok = list.filter(f => (canImage && isPhoto(f)) || anyFile);
    if (ok.length < list.length) toast((ui.imageReject as string) || `Attachments are not supported for ${netName(chat.network)} yet`);
    if (!ok.length) return;
    setFiles(cur => {
      const next = [...cur, ...ok];
      if (next.length > MAX_ATTACH) toast(`Up to ${MAX_ATTACH} files at a time`);
      return next.slice(0, MAX_ATTACH);
    });
    focus();
  };
  const acceptFile = (f: File) => acceptFiles([f]);
  if (attach) attach.current = acceptFile;
  if (putBack) putBack.current = (t, rep) => {
    setEditing(null);
    setText(cur => (cur.trim() && !cur.includes(t.trim()) ? t + '\n' + cur : cur.trim() ? cur : t));
    if (rep) setReplying(rep);
    requestAnimationFrame(() => { const i = input.current; if (i) { i.focus(); i.setSelectionRange(t.length, t.length); } });
  };
  const onPaste = (e: React.ClipboardEvent) => {
    const pasted = [...e.clipboardData.files];
    if (!pasted.length) return;
    e.preventDefault();
    acceptFiles(pasted);
  };
  const onPickFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = [...(e.target.files || [])];
    e.target.value = '';
    if (picked.length) acceptFiles(picked);
  };
  const empty = !text.trim() && !files.length;
  const fmts = canFormat(chat.network) ? formatsOf(chat.network) : [];
  const hint = isTouch.matches ? undefined
    : sendHint() + (canEdit ? ' · ↑ in an empty box: edit your last message' : '') + (canImage || anyFile ? ' · paste or drop files to attach them' : '')
      + (fmts.length ? ' · ' + fmts.map(f => formatShortcut(MOD_KEY, f) + ' ' + FORMAT_LABEL[f][1].toLowerCase()).join(', ') : '');
  const showMic = canVoice(chat) && !editing && (recording || empty);

  return (
    <form id="compose" onSubmit={e => { e.preventDefault(); submit(); }}
      onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
      onDrop={e => { const fs = [...e.dataTransfer.files]; if (fs.length) { e.preventDefault(); acceptFiles(fs); } }}>
      {editing && (
        <div id="editbar">
          <div style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column' }}><span className="lb">✎ Editing message</span><span className="pv">{editing.text}</span></div>
          <button type="button" title="Cancel (Esc)" onClick={() => { setEditing(null); focus(); }}>✕</button>
        </div>
      )}
      {!editing && replying && (
        <div id="replybar">
          <div style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column' }}>
            <span className="lb">↩ Reply to {replying.fromMe ? 'You' : (replying.sender || chat.name || 'message')}</span>
            <span className="pv">{replying.text}</span>
          </div>
          <button type="button" title="Cancel (Esc)" onClick={() => { setReplying(null); focus(); }}>✕</button>
        </div>
      )}
      <Attachments files={files} isPhoto={isPhoto} caption={!!text.trim()} onRemove={i => { setFiles(fs => fs.filter((_, j) => j !== i)); focus(); }} onClear={() => { setFiles([]); focus(); }} />
      {mentions.popup}
      {emoji && <EmojiPicker onPick={insertText} onClose={() => setEmoji(false)} />}
      {hasSel && fmts.length > 0 && !recording && (
        <div className="fmt-bar" role="toolbar" aria-label="Formatting">
          {fmts.map(f => <button type="button" key={f} className={'fmt-' + f} title={FORMAT_LABEL[f][1] + ' (' + formatShortcut(MOD_KEY, f) + ')'} aria-label={FORMAT_LABEL[f][1]}
            onMouseDown={e => e.preventDefault()} onClick={() => format(f)}>{FORMAT_LABEL[f][0]}</button>)}
        </div>
      )}
      {stickers && <StickerPicker chat={chat} topic={topic} replyTo={replying?.id} onSent={m => { setReplying(null); onSent(m); }} onClose={() => { setStickers(false); focus(); }} />}
      {(canImage || anyFile) && !editing && !recording && <>
        <input ref={fileInput} type="file" multiple accept={anyFile ? undefined : imageTypes} style={{ display: 'none' }} onChange={onPickFile} />
        <button type="button" id="filebtn" title={anyFile ? 'Attach files or pictures (or drop them on the chat, or paste them)' : 'Attach pictures (or drop them on the chat, or paste them)'} aria-label={anyFile ? 'Attach files' : 'Attach pictures'}
          onClick={() => fileInput.current?.click()}>📎</button>
      </>}
      {canStickers && !recording && (
        <button type="button" id="stkbtn" title="Stickers" aria-label="Stickers" aria-expanded={stickers} onClick={() => setStickers(s => { if (!s && isTouch.matches) input.current?.blur(); return !s; })}>🏷️</button>
      )}
      {!recording && !email && <button type="button" id="emojibtn" title="Emoji" aria-label="Emoji" aria-expanded={emoji}
        onMouseDown={e => e.preventDefault()} onClick={() => setEmoji(v => !v)}>😊</button>}
      {!recording && !editing && <button type="button" id="dictbtn" className={dict} aria-pressed={dict === 'live' || dict === 'starting'}
        title={dict === 'live' ? 'Listening: tap to stop; the text goes into the box' : dict === 'starting' ? 'Starting…' : 'Dictate: speak, the text goes into the box'}
        aria-label={dict === 'live' ? 'Stop dictation' : 'Dictate'} onMouseDown={e => e.preventDefault()} onClick={toggleDictation}>{dict === 'starting' ? '…' : '🗣'}</button>}
      <textarea id="input" ref={input} rows={1} title={hint} hidden={recording} aria-label={editing ? 'Edit message' : 'Message'}
        placeholder={editing ? 'Edit message' : email ? 'Reply to all…' : replying ? 'Reply…' : 'Message'} enterKeyHint={isTouch.matches ? 'enter' : 'send'}
        value={text} onChange={e => setText(e.target.value)} onKeyDown={onKeyDown} onPaste={onPaste}
        onSelect={e => { const t = e.currentTarget; setHasSel(t.selectionEnd > t.selectionStart); mentions.update(); }}
        onBlur={() => setHasSel(false)}
        onFocus={() => { if (stickers && isTouch.matches) setStickers(false); }} />
      {showMic ? <VoiceRecorder chat={chat} topic={topic} replying={replying} onSending={() => setReplying(null)} onSent={onSent} onActive={setRecording} />
      : <button className="primary" disabled={!editing && empty} title={editing ? 'Save the edit (Enter)' : isTouch.matches ? undefined : 'Send (' + (getPrefs().sendKey === 'mod' ? MOD_KEY + 'Enter' : 'Enter') + ')'}
        onMouseDown={e => e.preventDefault()}>{editing ? 'Save' : 'Send'}</button>}
    </form>
  );
}
