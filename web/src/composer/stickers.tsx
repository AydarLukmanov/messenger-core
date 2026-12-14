import { useEffect, useRef, useState } from 'react';
import type { AnimationItem } from 'lottie-web';
import { api, chatURL, fetchOK, msgURL } from '../core/api';
import { lazyImport } from '../core/chunkRecovery';
import { netUI } from '../core/nets';
import { errToast } from '../core/store';
import type { Chat, Message, Sticker } from '../core/types';
import { isTouch } from '../core/util';

// ---------- the three ways a sticker is drawn ----------

/** A Lottie animation (Telegram's .tgs once unzipped). The player is loaded on first use. */
function Lottie({ data, className }: { data: unknown; className: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let anim: AnimationItem | undefined, gone = false;
    lazyImport(() => import('lottie-web/build/player/lottie_light'))().then(({ default: lottie }) => {
      if (!gone) anim = lottie.loadAnimation({ container: ref.current!, renderer: 'svg', loop: true, autoplay: true, animationData: data });
    }, () => {});
    return () => { gone = true; anim?.destroy(); };
  }, [data]);
  return <div ref={ref} className={className} />;
}
/** .tgs = gzipped Lottie JSON */
const tgs = (r: Response) => new Response(r.body!.pipeThrough(new DecompressionStream('gzip'))).json();

/** A sticker picture. Zalo's animated stickers are a horizontal strip of square frames, played as a sprite (~100 ms per frame). */
function Sprite({ url, size, className = '' }: { url: string; size: number; className?: string }) {
  const [frames, setFrames] = useState(1);
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (frames < 2) return;
    const a = strip.current!.animate([{ backgroundPosition: '0 0' }, { backgroundPosition: -frames * size + 'px 0' }],
      { duration: frames * 100, iterations: Infinity, easing: `steps(${frames})` });
    return () => a.cancel();
  }, [frames, size]);
  if (frames < 2) return <img className={className} alt="Sticker" src={url} onLoad={e => setFrames(Math.round(e.currentTarget.naturalWidth / e.currentTarget.naturalHeight))} />;
  return <div ref={strip} className={className + ' sticker-anim'}
    style={{ width: size, height: size, backgroundImage: `url("${url}")`, backgroundSize: `${frames * size}px ${size}px`, backgroundRepeat: 'no-repeat' }} />;
}

const Loop = ({ url, className }: { url: string; className?: string }) => <video className={className} src={url} autoPlay loop muted playsInline />;

// ---------- a sticker message: loads by itself once scrolled into view ----------

type Loaded = { lottie: unknown } | { video: string } | { img: string } | 'failed';

export function MsgSticker({ m }: { m: Message }) {
  const [st, setSt] = useState<Loaded | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let gone = false;
    const load = async () => {
      try {
        const r = await fetchOK(msgURL(m, 'media'));
        const mime = m.mime || r.headers.get('Content-Type') || '';
        const loaded: Loaded = mime === 'application/x-tgsticker' ? { lottie: await tgs(r) }
          : { [mime.startsWith('video/') ? 'video' : 'img']: URL.createObjectURL(await r.blob()) } as Loaded;
        if (!gone) setSt(loaded);
      } catch (e) {
        console.warn('sticker', m.id, e);
        if (!gone) setSt('failed');
      }
    };
    const io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) { io.disconnect(); load(); } },
      { root: box.current!.closest('#msgs'), rootMargin: '300px' });
    io.observe(box.current!);
    return () => { gone = true; io.disconnect(); };
  }, [m.chatId, m.id, m.mime]);

  if (!st) return <div ref={box} className="sticker-box" />;
  if (st === 'failed') return <div>{m.text || '🏷️ Sticker'}</div>;
  if ('lottie' in st) return <Lottie data={st.lottie} className="sticker-box" />;
  return 'video' in st ? <Loop url={st.video} className="mv sticker" /> : <Sprite url={st.img} size={130} className="mv sticker" />;
}

// ---------- the picker next to the message box (Telegram, Zalo) ----------

function PickerTgs({ url, emoji }: { url: string; emoji?: string }) {
  const [data, setData] = useState<unknown>(null);
  useEffect(() => { fetchOK(url).then(tgs).then(setData, () => setData(false)); }, [url]);
  return data ? <Lottie data={data} className="tgs" /> : <div className="tgs">{data === false && (emoji || '🏷️')}</div>;
}

// what the grid shows: recent stickers (''), a search (?q=) or one pack (?cat=)
type View = { query: string; pack?: boolean };

export function StickerPicker({ chat, topic, replyTo, onSent, onClose }: { chat: Chat; topic: number; replyTo?: string; onSent: (m: Message) => void; onClose: () => void }) {
  const [text, setText] = useState('');
  const [view, setView] = useState<View>({ query: '' });
  const [list, setList] = useState<Sticker[] | string | null>(null); // string: error
  const url = (rest: string) => chatURL(chat.id, '/stickers' + rest);
  const q = text.trim(), search: View = { query: q ? '?q=' + encodeURIComponent(q) : '' };

  // typing searches after a pause (and leaves the pack view)
  useEffect(() => {
    const t = setTimeout(() => setView(v => (!v.pack && v.query === search.query ? v : search)), 350);
    return () => clearTimeout(t);
  }, [search.query]);
  useEffect(() => {
    let gone = false;
    setList(null);
    api<Sticker[]>(url(view.query)).then(l => { if (!gone) setList(l); }, e => { if (!gone) setList('Stickers: ' + e.message); });
    return () => { gone = true; };
  }, [view]);

  const [busy, setBusy] = useState(''); // the sticker being sent
  const send = (s: Sticker) => {
    if (busy) return;
    setBusy(s.id);
    api<Message>(chatURL(chat.id, '/sticker'), { id: s.id, cateId: s.cateId, type: s.type, topic, replyTo: replyTo || undefined })
      .then(onSent, errToast('Sticker: ')).finally(() => setBusy(''));
  };
  const emojiStickers = !!netUI(chat.network).stickerEmoji, recent = !view.pack && !view.query;
  const picture = (s: Sticker) => {
    const src = url('/' + s.id);
    if (!emojiStickers) return <Sprite url={src} size={68} />;
    if (s.thumb || s.mime === 'image/webp') return <img src={src} alt={s.emoji || 'Sticker'} loading="lazy" />;
    return s.mime === 'video/webm' ? <Loop url={src} /> : <PickerTgs url={src} emoji={s.emoji} />;
  };

  return (
    <div id="stk">
      <div className="bar">
        <button type="button" className={'rec' + (recent ? ' on' : '')} title="Stickers you sent or received" onClick={() => { setText(''); setView({ query: '' }); }}>🕘 Recent</button>
        <input type="search" autoFocus={!isTouch.matches} enterKeyHint="search" placeholder="Search stickers (e.g. hello, love, haha)" value={text}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }} />
        <button type="button" className="x" title="Close (Esc)" aria-label="Close stickers" onClick={onClose}>✕</button>
      </div>
      <div className="grid">
        {list === null ? <div className="note">Loading…</div> : typeof list === 'string' ? <div className="note">{list}</div> : <>
          {view.pack && <div className="note"><button type="button" onClick={() => setView(search)}>‹ Back</button> Sticker pack</div>}
          {!list.length && <div className="note">{!recent ? 'No stickers found.'
            : emojiStickers ? 'No favorite or recent stickers yet: search for one above (a word or an emoji).'
              : 'No stickers in your chats yet: search for one above (e.g. "hello").'}</div>}
          {list.map(s => (
            <div key={s.id} className={'cell' + (busy === s.id ? ' busy' : '')} role="button" tabIndex={0} aria-label={'Send sticker' + (s.emoji ? ' ' + s.emoji : '')}
              title={busy === s.id ? 'Sending…' : 'Send sticker' + (s.emoji ? ' ' + s.emoji : '')} onClick={() => send(s)}
              onKeyDown={e => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); send(s); } }}>
              {picture(s)}
              {!view.pack && s.cateId && <button type="button" className="pk" title="Show the whole pack" aria-label="Show the whole pack"
                onClick={e => { e.stopPropagation(); setView({ query: '?cat=' + encodeURIComponent(s.cateId!), pack: true }); }}>▦</button>}
            </div>
          ))}
        </>}
      </div>
    </div>
  );
}
