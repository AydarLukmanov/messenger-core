import { useEffect, useRef, useState } from 'react';
import { chatURL, postForm } from '../core/api';
import { chatHasCap, netName } from '../core/nets';
import { getState, toast } from '../core/store';
import type { Chat, Message } from '../core/types';
import { unlockAudio } from '../voice/voice';

// Voice messages from the composer's 🎙 button (Telegram, WhatsApp).
// Hold to record and release to send; slide left while holding to cancel. A short tap records
// hands-free instead: ✕ (or Esc) cancels, ➤ (or Enter) sends. The recording goes to
// POST /api/chats/{id}/send as multipart "voice" (send_voice_note.go turns it into Ogg/Opus).

export const canVoice = (chat: Chat) => chatHasCap(getState().accounts, chat, 'voice');
export const voiceWhyNot = (chat: Chat) => `Voice messages can’t be sent to ${netName(chat.network)} from here`;

const MAX_SECONDS = 15 * 60;
const CANCEL_DX = 90;
const TAP_MS = 350;

function pickMime() {
  const opts = ['audio/ogg;codecs=opus', 'audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
  return opts.find(t => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported?.(t)) || '';
}
const fmt = (s: number) => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');

interface Props {
  chat: Chat;
  topic: number;
  replying: Message | null;
  onSending: () => void; // clears the reply bar
  onSent: (m: Message) => void;
  onActive: (on: boolean) => void;
}

type Mode = 'off' | 'hold' | 'locked';

export function VoiceRecorder({ chat, topic, replying, onSending, onSent, onActive }: Props) {
  const [mode, setMode] = useState<Mode>('off');
  const [secs, setSecs] = useState(0);
  const [levels, setLevels] = useState<number[]>([]);
  const [slide, setSlide] = useState(0); // px slid left while holding
  const rec = useRef<{ mr: MediaRecorder; stream: MediaStream; chunks: Blob[]; levels: number[]; t0: number; timer: number; cleanup: () => void; send: boolean } | null>(null);
  const hold = useRef({ x: 0, t: 0, id: -1 });
  const modeRef = useRef<Mode>('off');
  const setM = (m: Mode) => { modeRef.current = m; setMode(m); onActive(m !== 'off'); };

  const start = async () => {
    if (rec.current) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setM('off');
      return toast('Recording needs microphone access (https or localhost) and a browser that can record audio');
    }
    const ac = unlockAudio(); // inside the tap: iOS keeps contexts made later suspended
    let stream: MediaStream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } }); }
    catch (e) { setM('off'); return toast('🎙 Microphone: ' + ((e as Error).name === 'NotAllowedError' ? 'access denied' : (e as Error).message)); }
    if (modeRef.current === 'off') { stream.getTracks().forEach(t => t.stop()); return; } // released/cancelled while asking
    const mime = pickMime();
    const mr = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : undefined);
    const src = ac.createMediaStreamSource(stream);
    const an = ac.createAnalyser();
    an.fftSize = 512;
    src.connect(an);
    const buf = new Uint8Array(an.fftSize);
    const r = {
      mr, stream, chunks: [] as Blob[], levels: [] as number[], t0: performance.now(), send: false, timer: 0,
      cleanup: () => { clearInterval(r.timer); try { src.disconnect(); } catch { /* */ } stream.getTracks().forEach(t => t.stop()); },
    };
    r.timer = window.setInterval(() => {
      an.getByteTimeDomainData(buf);
      let peak = 0;
      for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
      r.levels.push(Math.min(100, Math.round(Math.sqrt(peak / 128) * 100)));
      setLevels(r.levels.slice(-48));
      const s = (performance.now() - r.t0) / 1000;
      setSecs(s);
      if (s >= MAX_SECONDS) finish(true);
    }, 100);
    mr.ondataavailable = e => { if (e.data.size) r.chunks.push(e.data); };
    mr.onstop = () => { r.cleanup(); if (r.send) void upload(r.chunks, mr.mimeType || mime, (performance.now() - r.t0) / 1000, r.levels); };
    mr.start(250);
    rec.current = r;
  };

  const finish = (send: boolean) => {
    const r = rec.current;
    rec.current = null;
    setM('off'); setSecs(0); setLevels([]); setSlide(0);
    if (!r) return;
    if (send && (performance.now() - r.t0) < 600) { send = false; toast('Too short: hold 🎙 to record, or tap it to record hands-free'); }
    r.send = send;
    if (r.mr.state !== 'inactive') r.mr.stop(); else r.cleanup();
  };

  const upload = async (chunks: Blob[], mime: string, seconds: number, lv: number[]) => {
    const blob = new Blob(chunks, { type: mime || 'audio/webm' });
    if (!blob.size) return toast('Nothing was recorded');
    const ext = mime.includes('ogg') ? 'ogg' : mime.includes('mp4') ? 'm4a' : 'webm';
    const form = new FormData();
    form.append('voice', blob, 'voice.' + ext);
    form.append('seconds', String(Math.round(seconds)));
    form.append('waveform', lv.join(','));
    form.append('topic', String(topic));
    const rep = replying;
    if (rep?.id) form.append('replyTo', rep.id);
    onSending();
    toast('Sending voice message…');
    try { onSent(await postForm<Message>(chatURL(chat.id, '/send'), form)); toast(''); }
    catch (e) { toast('Voice message not sent: ' + (e as Error).message); }
  };

  // keys while recording: Esc cancels, Enter sends
  useEffect(() => {
    if (mode === 'off') return;
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
      else if (e.key === 'Enter' && mode === 'locked') { e.preventDefault(); finish(true); }
    };
    addEventListener('keydown', key, true);
    return () => removeEventListener('keydown', key, true);
  }, [mode]);
  useEffect(() => () => { const r = rec.current; rec.current = null; if (r) { r.send = false; if (r.mr.state !== 'inactive') r.mr.stop(); r.cleanup(); } }, []);
  useEffect(() => { if (rec.current) finish(false); }, [chat.id, topic]);

  const down = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    if (modeRef.current === 'locked') return; // the button is ➤ now: pointerup sends
    e.currentTarget.setPointerCapture(e.pointerId);
    hold.current = { x: e.clientX, t: performance.now(), id: e.pointerId };
    setM('hold');
    void start();
  };
  const move = (e: React.PointerEvent) => {
    if (modeRef.current !== 'hold' || e.pointerId !== hold.current.id) return;
    const dx = Math.max(0, hold.current.x - e.clientX);
    setSlide(dx);
    if (dx > CANCEL_DX) { finish(false); toast('Recording cancelled'); }
  };
  const up = (e: React.PointerEvent) => {
    if (modeRef.current === 'locked') { finish(true); return; }
    if (modeRef.current !== 'hold' || e.pointerId !== hold.current.id) return;
    if (!rec.current || performance.now() - hold.current.t < TAP_MS) { setM('locked'); setSlide(0); } // a tap (or the mic still starting): keep recording hands-free
    else finish(true);
  };

  const active = mode !== 'off';
  return <>
    {active && (
      <div className={'vr-bar' + (mode === 'hold' ? ' hold' : '')} role="status" aria-live="polite" style={slide ? { transform: `translateX(${-Math.min(slide, CANCEL_DX)}px)`, opacity: 1 - slide / (CANCEL_DX * 1.6) } : undefined}>
        <span className="vr-dot" aria-hidden="true" />
        <span className="vr-time">{fmt(secs)}</span>
        <span className="vr-wave" aria-hidden="true">{levels.map((v, i) => <i key={i} style={{ height: Math.max(8, v) + '%' }} />)}</span>
        {mode === 'hold' ? <span className="vr-hint">‹ slide to cancel</span>
          : <button type="button" className="vr-cancel" title="Cancel (Esc)" aria-label="Cancel recording" onClick={() => finish(false)}>✕</button>}
      </div>
    )}
    <button type="button" id="micbtn" className={active ? 'on ' + mode : ''}
      title={mode === 'locked' ? 'Send voice message (Enter)' : active ? 'Release to send · slide left to cancel' : 'Voice message: hold to record, or tap to record hands-free'}
      aria-label={mode === 'locked' ? 'Send voice message' : 'Record voice message'}
      onPointerDown={down} onPointerMove={move} onPointerUp={up}
      onPointerCancel={() => { if (modeRef.current === 'hold') finish(false); }}
      onContextMenu={e => e.preventDefault()}
      onKeyDown={e => { if ((e.key === 'Enter' || e.key === ' ') && modeRef.current === 'off') { e.preventDefault(); setM('locked'); void start(); } }}>
      {mode === 'locked' ? '➤' : '🎙'}
    </button>
  </>;
}
