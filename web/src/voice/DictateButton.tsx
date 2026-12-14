import { useEffect, useRef, useState } from 'react';
import { toast } from '../core/store';
import { GPTDictation, unlockAudio, type VoiceState } from './voice';

// 🗣 dictation for any text box (ChatGPT speech → text, voice.ts GPTDictation): the words are added after
// what the box holds when the button is tapped, as they are heard. Saved in the Dictations history like the chat's 🗣.
export function DictateButton({ value, onText, source, field, disabled, className, resetKey }: {
  value: string; onText: (v: string) => void; source: string;
  field?: React.RefObject<HTMLInputElement | HTMLTextAreaElement | null>; disabled?: boolean; className?: string;
  /** Increment when the host clears/submits the field so active or draining dictation never writes stale text back. */
  resetKey?: number;
}) {
  const [state, setState] = useState<VoiceState | 'finishing'>('off');
  const ref = useRef<GPTDictation | null>(null);
  const draining = useRef<GPTDictation | null>(null);
  const prevReset = useRef(resetKey);
  useEffect(() => () => { ref.current?.cancel(); draining.current?.cancel(); }, []);
  useEffect(() => {
    if (resetKey === prevReset.current) return;
    prevReset.current = resetKey;
    ref.current?.cancel(); ref.current = null;
    draining.current?.cancel(); draining.current = null;
  }, [resetKey]);
  const toggle = () => {
    if (draining.current) return;
    if (ref.current) {
      const d = ref.current;
      ref.current = null;
      draining.current = d;
      setState('finishing');
      d.stop();
      return;
    }
    unlockAudio(); // inside the tap (iOS)
    const base = field?.current ? field.current.value : value;
    const join = (t: string) => !t ? base : base && !/\s$/.test(base) ? base + ' ' + t : base + t;
    const d: GPTDictation = new GPTDictation(
      t => { onText(join(t)); requestAnimationFrame(() => { const i = field?.current; if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); } }); },
      (s, info) => {
        setState(s);
        if (s === 'error') toast('🗣 ' + info);
        if (s === 'off' || s === 'error') {
          if (ref.current === d) ref.current = null;
          if (draining.current === d) draining.current = null;
        }
      },
      t => onText(join(t)));
    d.source = source;
    ref.current = d;
    void d.start();
  };
  const live = state === 'live' || state === 'starting';
  return <button type="button" className={'dictate ' + state + (className ? ' ' + className : '')} aria-pressed={live} disabled={state === 'finishing' || (disabled && !live)}
    title={state === 'finishing' ? 'Finishing transcription…' : state === 'live' ? 'Listening: tap to stop' : state === 'starting' ? 'Starting…' : 'Dictate: speak, the text goes into the box'}
    aria-label={state === 'finishing' ? 'Finishing transcription' : state === 'live' ? 'Stop dictation' : 'Dictate'} onMouseDown={e => e.preventDefault()} onClick={toggle}>{state === 'starting' || state === 'finishing' ? '…' : '🗣'}</button>;
}
