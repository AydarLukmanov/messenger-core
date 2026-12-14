// The browser's microphone as a virtual microphone on the server's computer (GET /api/voice, vmic/ in Go).

export type VoiceState = 'off' | 'starting' | 'live' | 'error';

/** Debug line into the server log (POST /api/voice/log). */
export function vlog(...a: unknown[]) {
  const s = Math.round(performance.now()) + 'ms ' + a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ');
  void fetch('/api/voice/log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(s) }).catch(() => {});
}

const WORKLET = `registerProcessor('pcm16', class extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      const out = new Int16Array(ch.length);
      for (let i = 0; i < ch.length; i++) { const v = Math.max(-1, Math.min(1, ch[i])); out[i] = v < 0 ? v * 0x8000 : v * 0x7fff; }
      this.port.postMessage(out.buffer, [out.buffer]);
    }
    return true;
  }
});`;

// One AudioContext for the page, created/resumed inside a touch or click: iOS Safari keeps a context
// made outside a user gesture (e.g. after an await, or from a hold timer) suspended, so no audio flows.
let sharedAC: AudioContext | undefined;
let workletReady: Promise<void> | undefined;
/** Call from pointerdown/pointerup handlers (a user gesture) so the audio can run on iOS. */
export function unlockAudio(): AudioContext {
  // iOS leaves a context "interrupted" after a call, Siri or the phone sleeping; it may never come back: make a new one
  if (sharedAC && (sharedAC.state as string) === 'interrupted') { void sharedAC.close().catch(() => {}); sharedAC = undefined; }
  if (!sharedAC || sharedAC.state === 'closed') { sharedAC = new AudioContext(); workletReady = undefined; }
  if (sharedAC.state !== 'running') void sharedAC.resume().catch(() => {});
  return sharedAC;
}
function loadWorklet(ac: AudioContext) {
  if (!workletReady) {
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
    workletReady = ac.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
    workletReady.catch(() => { workletReady = undefined; });
  }
  return workletReady;
}

/** Streams the mic until stop(). onState reports progress; info is the mic name on the computer or the error. */
export class Voice {
  private ws?: WebSocket;
  private nodes: AudioNode[] = [];
  private media?: MediaStream;
  private chunks: ArrayBuffer[] = [];
  private stopped = false;

  constructor(private onState: (s: VoiceState, info?: string) => void, private onLevel?: (v: number) => void) {}

  /** machine: a herdr-core machine name, or '' for the computer running messenger. */
  async start(machine = '') {
    this.onState('starting');
    const ac = unlockAudio();
    vlog('start: ac', ac.state, 'gum', !!navigator.mediaDevices?.getUserMedia, 'secure', isSecureContext); // before any await: start() is called from a tap
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('This page has no microphone access (it needs https or localhost)');
      this.media = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      vlog('mic ok, stopped=', this.stopped);
      if (this.stopped) return this.stop();
      await loadWorklet(ac);
      vlog('worklet ok, ac', ac.state);
      if (this.stopped) return this.stop();
      const src = ac.createMediaStreamSource(this.media);
      const node = new AudioWorkletNode(ac, 'pcm16');
      src.connect(node);
      // the worklet only runs when connected to the output: through a muted gain
      const mute = ac.createGain(); mute.gain.value = 0; node.connect(mute).connect(ac.destination);
      this.nodes = [src, node, mute];
      if (ac.state !== 'running') await Promise.race([ac.resume(), new Promise(r => setTimeout(r, 1500))]);
      if (ac.state !== 'running') throw new Error('the browser keeps audio paused (' + ac.state + '): tap 🎤 once to turn it on, then hold');

      const u = new URL('/api/voice', location.href);
      u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
      u.searchParams.set('rate', String(ac.sampleRate));
      if (machine) u.searchParams.set('machine', machine);
      vlog('ws open', u.pathname + u.search);
      const ws = this.ws = new WebSocket(u);
      ws.binaryType = 'arraybuffer';
      let ready = false;
      node.port.onmessage = e => {
        const b = e.data as ArrayBuffer;
        if (this.onLevel) { const a = new Int16Array(b); let m = 0; for (let i = 0; i < a.length; i += 8) m = Math.max(m, Math.abs(a[i])); this.onLevel(m / 0x8000); }
        if (!ready) return;
        // send ~20 ms packets (the worklet gives 128 samples ≈ 2.7 ms)
        this.chunks.push(b);
        if (this.chunks.length >= 8 && ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 1_000_000) {
          const all = new Uint8Array(this.chunks.reduce((n, c) => n + c.byteLength, 0));
          let o = 0; for (const c of this.chunks) { all.set(new Uint8Array(c), o); o += c.byteLength; }
          ws.send(all.buffer);
          this.chunks = [];
        } else if (this.chunks.length > 1500) this.chunks = []; // network stuck for ~4 s: drop
      };
      ws.onmessage = e => {
        if (typeof e.data !== 'string') return;
        const m = JSON.parse(e.data) as { type: string; mic?: string; error?: string; hint?: string };
        if (m.type === 'ready') { ready = true; this.onState('live', m.mic); }
        else if (m.type === 'drained') { this.onDrained?.(); }
        else if (m.type === 'error') { this.fail(m.error + (m.hint ? ' — ' + m.hint : '')); }
      };
      ws.onclose = () => { this.onDrained?.(); if (!this.stopped) this.fail(ready ? 'the connection to the computer closed' : 'could not reach the computer for the voice stream'); };
    } catch (e) {
      this.fail(micError(e));
    }
  }

  private fail(msg: string) {
    vlog('fail:', msg, 'stopped=', this.stopped);
    if (this.stopped) return;
    this.cleanup();
    this.stopped = true;
    this.onState('error', msg);
  }

  private cleanup() {
    this.media?.getTracks().forEach(t => t.stop());
    this.nodes.forEach(n => n.disconnect()); this.nodes = []; // the shared context stays (and stays unlocked)
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) this.ws.close();
  }

  private onDrained?: () => void;
  /** Ends the talk without losing its tail: stops the mic, sends what is left, and resolves once the
   * server has played it all into the virtual mic (max 6 s). Call stop() afterwards. */
  finish(): Promise<void> {
    const ws = this.ws;
    this.media?.getTracks().forEach(t => t.stop());
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.resolve();
    if (this.chunks.length) {
      const all = new Uint8Array(this.chunks.reduce((n, c) => n + c.byteLength, 0));
      let o = 0; for (const c of this.chunks) { all.set(new Uint8Array(c), o); o += c.byteLength; }
      ws.send(all.buffer); this.chunks = [];
    }
    ws.send(JSON.stringify({ type: 'end' }));
    const t0 = performance.now();
    return new Promise(res => {
      const done = () => { this.onDrained = undefined; clearTimeout(to); vlog('drained after', Math.round(performance.now() - t0), 'ms'); res(); };
      const to = setTimeout(done, 6000);
      this.onDrained = done;
    });
  }

  stop() {
    if (this.stopped && !this.media) return;
    this.stopped = true;
    this.cleanup();
    this.media = undefined;
    this.onState('off');
  }
}

/** getUserMedia's errors in plain words (they come as bare DOMException names like "NotAllowedError"). */
function micError(e: unknown): string {
  const n = e instanceof DOMException ? e.name : '';
  if (n === 'NotAllowedError' || n === 'SecurityError') return "the microphone is blocked: allow it for this site in the browser's settings";
  if (n === 'NotFoundError' || n === 'OverconstrainedError') return 'no microphone found on this device';
  if (n === 'NotReadableError' || n === 'AbortError') return 'the microphone is busy (another app is using it)';
  return e instanceof Error ? e.message : String(e);
}

// ---------- push-to-talk: what holding 🎤 sends to the selected terminal ----------
/** hold: repeat a key while held (a held key's auto-repeat; Claude Code's hold-Space). press: one key on press, one on release. */
export interface TalkPreset { label: string; title: string; hold?: string; press?: string; release?: string }

export const TALK_PRESETS: Record<string, TalkPreset> = {
  'hold-space': { label: '␣ hold', title: 'Hold Space (Claude Code voice: /voice, hold mode)', hold: ' ' },
  'f5-enter': { label: 'F5 ⏎', title: 'F5 to start, Enter to stop (Antigravity agy dictation)', press: '\x1b[15~', release: '\r' },
  'f5-f5': { label: 'F5 F5', title: 'F5 to start, F5 to stop', press: '\x1b[15~', release: '\x1b[15~' },
  'audio': { label: 'audio', title: 'Only the microphone, no keys', },
  'gpt': { label: '🗣 Dictate', title: 'Speech-to-text typed into the terminal' },
};

/** The preset for a program: saved choice, else a default by name. */
export function talkPresetFor(program: string): string {
  const saved = localStorage.getItem('hd.talk.' + program);
  if (saved && TALK_PRESETS[saved]) return saved;
  return 'gpt'; // one voice input for everything: ChatGPT text (the key presets stay for the virtual mic)
}
export const setTalkPreset = (program: string, id: string) => localStorage.setItem('hd.talk.' + program, id);

/** Sends a preset's keys for one press; returns the release function. hold(key) asks the server to
 * repeat the key itself (~ macOS fast key repeat, 30 ms): repeating it from the browser breaks on a
 * phone's network, where the keys arrive in bursts with gaps and Claude Code sees the key released. */
export function talkKeys(id: string, send: (s: string) => void, hold: (key: string) => void): () => void {
  const p = TALK_PRESETS[id] ?? TALK_PRESETS.audio;
  if (p.hold) {
    hold(p.hold);
    const t = setInterval(() => hold(p.hold!), 1000); // keepalive: the server stops after 3 s without one
    return () => { clearInterval(t); hold(''); };
  }
  if (p.press) send(p.press);
  return () => { if (p.release) send(p.release); };
}

// ---------- 🤖 ChatGPT text: record full audio in the browser, transcribe in one batch (POST /api/dictate/transcribe) ----------
const REC_MIMES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
function pickRecMime(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return '';
  return REC_MIMES.find(m => MediaRecorder.isTypeSupported(m)) || '';
}
function extForMime(mime: string): string {
  const base = mime.split(';')[0].trim().toLowerCase();
  if (base === 'audio/mp4' || base === 'audio/m4a') return 'audio.mp4';
  if (base === 'audio/ogg') return 'audio.ogg';
  if (base === 'audio/wav') return 'audio.wav';
  return 'audio.webm';
}

/** Hybrid dictation: records the complete audio locally in the browser with MediaRecorder (so nothing is
 * ever dropped) while streaming a live preview via /api/dictate (onInterim). On stop(), uploads the whole
 * clip to POST /api/dictate/transcribe and replaces the preview with the full-context batch transcript (onText). */
export class GPTDictation {
  private media?: MediaStream;
  private rec?: MediaRecorder;
  private blobs: Blob[] = [];
  private mime = '';
  private ws?: WebSocket;
  private pcmChunks: ArrayBuffer[] = [];
  private finals: { id: string; text: string }[] = [];
  private partial: { id: string; text: string } | null = null;
  private nodes: AudioNode[] = [];
  private abort?: AbortController;
  private stopped = false;
  private ended = false;
  private peak = 0;
  private measured = false;
  /** Where it was dictated (composer | agents | projects | quick): saved with the text in Dictations history. */
  source = '';
  constructor(private onText: (t: string) => void, private onState: (s: VoiceState, info?: string) => void,
    private onInterim?: (t: string) => void, private onLevel?: (v: number) => void) {}

  private streamText() {
    const parts = this.finals.map(f => f.text);
    if (this.partial && !this.finals.some(f => f.id === this.partial!.id)) parts.push(this.partial.text);
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  /** Call from a tap (iOS needs audio unlocked inside the gesture for the live preview stream). */
  async start() {
    this.onState('starting');
    try {
      const ac = unlockAudio();
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('This page has no microphone access (it needs https or localhost)');
      if (typeof MediaRecorder === 'undefined') throw new Error('This browser does not support audio recording (MediaRecorder)');
      const media = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      if (this.stopped || this.ended) {
        media.getTracks().forEach(t => t.stop());
        if (!this.ended) { this.ended = true; this.onState('off'); }
        return;
      }
      this.media = media;
      const mime = pickRecMime();
      const rec = new MediaRecorder(media, mime ? { mimeType: mime } : undefined);
      this.rec = rec;
      this.mime = rec.mimeType || mime || 'audio/webm';
      this.blobs = [];
      rec.ondataavailable = e => { if (e.data && e.data.size > 0) this.blobs.push(e.data); };
      rec.onerror = () => this.fail('Recording failed');
      rec.start(250); // buffer locally in 250 ms slices so the full recording is preserved
      vlog('gpt dictation[hybrid]: recording', this.mime);
      this.onState('live', 'Recording…');
      // Start live streaming preview in parallel; if it fails or drops, MediaRecorder still has the full audio.
      void this.startPreview(ac, media);
    } catch (e) {
      this.fail(micError(e));
    }
  }

  private async startPreview(ac: AudioContext, media: MediaStream) {
    try {
      const u = new URL('/api/dictate', location.href);
      u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
      u.searchParams.set('rate', String(ac.sampleRate));
      u.searchParams.set('preview', '1');
      const lang = localStorage.getItem('hd.gptLang') || '';
      if (lang) u.searchParams.set('lang', lang);
      const ws = this.ws = new WebSocket(u);
      ws.binaryType = 'arraybuffer';
      ws.onmessage = e => {
        if (this.stopped || this.ended || typeof e.data !== 'string') return;
        const m = JSON.parse(e.data) as { type: string; id?: string; text?: string };
        if (m.type === 'partial') { this.partial = { id: m.id!, text: m.text! }; this.onInterim?.(this.streamText()); }
        else if (m.type === 'final') {
          const f = this.finals.find(x => x.id === m.id);
          if (f) f.text = m.text!; else this.finals.push({ id: m.id!, text: m.text! });
          this.onInterim?.(this.streamText());
        }
      };
      ws.onopen = () => this.flushPCM();
      ws.onerror = () => this.closePreview();

      await loadWorklet(ac);
      if (this.stopped || this.ended) { this.closePreview(); return; }
      const src = ac.createMediaStreamSource(media);
      const node = new AudioWorkletNode(ac, 'pcm16');
      src.connect(node);
      const mute = ac.createGain(); mute.gain.value = 0; node.connect(mute).connect(ac.destination);
      this.nodes = [src, node, mute];
      if (ac.state !== 'running') await Promise.race([ac.resume(), new Promise(r => setTimeout(r, 1500))]);
      if (ac.state !== 'running' || this.stopped || this.ended) { this.closePreview(); return; }
      node.port.onmessage = e => {
        if (this.stopped || this.ended) return;
        const b = e.data as ArrayBuffer;
        let p = 0;
        for (const s of new Int16Array(b)) p = Math.max(p, Math.abs(s));
        const norm = p / 0x8000;
        if (norm > 0) this.measured = true;
        this.peak = Math.max(this.peak, norm);
        this.onLevel?.(norm);
        this.pcmChunks.push(b);
        if (this.pcmChunks.length >= 16) this.flushPCM();
      };
    } catch {
      this.closePreview(); // preview is best-effort; MediaRecorder still captures the full clip
    }
  }

  private flushPCM() {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || !this.pcmChunks.length) return;
    const all = new Uint8Array(this.pcmChunks.reduce((n, c) => n + c.byteLength, 0));
    let o = 0; for (const c of this.pcmChunks) { all.set(new Uint8Array(c), o); o += c.byteLength; }
    ws.send(all.buffer); this.pcmChunks = [];
  }

  private closePreview() {
    this.pcmChunks = [];
    this.nodes.forEach(n => n.disconnect()); this.nodes = [];
    if (this.ws) {
      const ws = this.ws; this.ws = undefined;
      if (ws.readyState <= WebSocket.OPEN) ws.close();
    }
  }

  private release() {
    this.closePreview();
    this.media?.getTracks().forEach(t => t.stop()); this.media = undefined;
  }

  private async upload() {
    if (this.ended) return;
    const blob = new Blob(this.blobs, { type: this.mime || this.blobs[0]?.type || 'audio/webm' });
    if (blob.size === 0) {
      this.fail('No audio was recorded. Try speaking a bit longer.');
      return;
    }
    const u = new URL('/api/dictate/transcribe', location.href);
    const lang = localStorage.getItem('hd.gptLang') || '';
    if (lang) u.searchParams.set('lang', lang);
    if (this.source) u.searchParams.set('src', this.source);
    const fd = new FormData();
    fd.append('file', blob, extForMime(blob.type || this.mime));

    const ctrl = this.abort = new AbortController();
    let lastErr = 'Transcription failed';
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.ended) return;
      try {
        const res = await fetch(u.pathname + u.search, { method: 'POST', body: fd, signal: ctrl.signal });
        if (res.ok) {
          const data = await res.json() as { text?: string };
          if (this.ended) return;
          const t = (data.text || '').trim();
          const peakPct = this.peak * 100;
          vlog('gpt dictation[batch] end', Math.round(blob.size / 1024) + 'KB', t.length + ' chars', 'peak', peakPct.toFixed(1) + '%');
          if (!t) {
            const fallback = this.streamText();
            if (fallback) {
              this.ended = true;
              this.blobs = [];
              this.onText(fallback);
              this.onState('off');
              return;
            }
            this.fail(this.measured && peakPct < 1
              ? 'The microphone picked up little or no sound. Check the input selected in your browser (on a Mac: the input level in System Settings).'
              : 'Transcription returned no words. Try speaking closer to the microphone.');
            return;
          }
          this.ended = true;
          this.blobs = [];
          this.onText(t);
          this.onState('off');
          return;
        }
        lastErr = (await res.text()).trim() || ('Transcription failed (' + res.status + ')');
        if (res.status < 500 && res.status !== 424) break; // don't retry client errors
      } catch (e) {
        if (ctrl.signal.aborted || this.ended) return;
        lastErr = e instanceof Error ? e.message : String(e);
      }
      if (attempt === 0) await new Promise(r => setTimeout(r, 1000));
    }
    this.fail(lastErr);
  }

  private fail(msg: string) {
    if (this.ended) return;
    this.ended = true;
    this.abort?.abort();
    this.release();
    this.blobs = [];
    vlog('gpt dictation[batch] fail:', msg);
    const fallback = this.streamText();
    if (fallback) this.onText(fallback); // keep streamed preview if batch failed
    this.onState('error', msg);
  }

  /** Ends recording, closes the preview stream, and uploads the whole clip to replace with the final batch transcript. */
  stop() {
    if (this.stopped || this.ended) return;
    this.stopped = true;
    this.closePreview();
    this.onLevel?.(0);
    const rec = this.rec;
    if (!rec || rec.state === 'inactive') {
      this.release();
      this.ended = true;
      this.onState('off');
      return;
    }
    this.onState('starting', 'Finalizing…');
    rec.onstop = () => {
      this.release();
      void this.upload();
    };
    try { rec.stop(); } catch { this.release(); void this.upload(); }
  }

  /** Aborts recording or an in-flight transcription immediately without delivering text. */
  cancel() {
    if (this.ended) return;
    this.stopped = true;
    this.ended = true;
    this.abort?.abort();
    const rec = this.rec;
    if (rec) {
      rec.onstop = null;
      rec.ondataavailable = null;
      if (rec.state !== 'inactive') { try { rec.stop(); } catch { /* ignore */ } }
    }
    this.release();
    this.blobs = [];
    this.onState('off');
  }
}
