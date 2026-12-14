// Persistent per-chat media upload queue with live progress (browser -> server via XHR,
// server -> Telegram via SSE upload events), cancellation, retry, and flicker-free handoff.
import { useSyncExternalStore } from 'react';
import { chatURL, msgURL, SESSION } from '../core/api';
import { netUI } from '../core/nets';
import { seedMediaBlob } from '../chat/Media';
import { onEvent, toast } from '../core/store';
import type { Chat, Message, Network } from '../core/types';

export type UploadState = 'queued' | 'uploading' | 'failed';
export type UploadPhase = 'queued' | 'transfer' | 'network' | 'finalizing';

export interface MediaUpload {
  id: string;
  chatId: string;
  topic: number;
  network: Network;
  file: File;
  isPhoto: boolean;
  caption: string;
  replyToId?: string;
  replySender?: string;
  replyText?: string;
  ts: number; // unix seconds
  previewUrl: string; // local object URL for photos
  state: UploadState;
  phase: UploadPhase;
  progress: number; // 0..100 smooth overall progress
  uploadedBytes: number;
  totalBytes: number;
  error?: string;
}

interface InternalUpload extends MediaUpload {
  xhr?: XMLHttpRequest;
  settled?: boolean;
  doneMsgId?: string;
}

const EMPTY: MediaUpload[] = [];
let items: InternalUpload[] = [];
const runningChats = new Set<string>();
const subs = new Set<() => void>();
const snapCache = new Map<string, MediaUpload[]>();
const sentListeners = new Set<(m: Message) => void>();

function notify() {
  snapCache.clear();
  for (const fn of subs) fn();
}

function subscribe(fn: () => void) {
  subs.add(fn);
  return () => { subs.delete(fn); };
}

function chatKey(chatId: string, topic: number) {
  return chatId + '#' + (topic || 0);
}

/** Returns queued, uploading, and failed media items for one chat (and forum topic). */
export function useChatUploads(chatId: string, topic: number): MediaUpload[] {
  const key = chatKey(chatId, topic);
  return useSyncExternalStore(subscribe, () => {
    let cached = snapCache.get(key);
    if (!cached) {
      const list = items.filter(u => u.chatId === chatId && (u.topic || 0) === (topic || 0));
      cached = list.length ? list : EMPTY;
      snapCache.set(key, cached);
    }
    return cached;
  });
}

/** Subscribes to completed media uploads so the open chat view can append & auto-show them immediately. */
export function onMediaSent(fn: (m: Message) => void) {
  sentListeners.add(fn);
  return () => { sentListeners.delete(fn); };
}

function updateItem(id: string, patch: Partial<InternalUpload>) {
  const idx = items.findIndex(u => u.id === id);
  if (idx < 0) return;
  items = items.map((u, i) => (i === idx ? { ...u, ...patch } : u));
  notify();
}

function removeItem(id: string) {
  const target = items.find(u => u.id === id);
  if (!target) return;
  if (target.previewUrl) URL.revokeObjectURL(target.previewUrl);
  items = items.filter(u => u.id !== id);
  notify();
}

function finishItem(item: InternalUpload, msg?: Message) {
  if (item.settled) return;
  item.settled = true;
  if (msg) {
    if (item.isPhoto) seedMediaBlob(msgURL(msg, 'media'), item.file);
    for (const fn of sentListeners) fn(msg);
  }
  removeItem(item.id);
}

// Listen to server SSE events for real Telegram chunk progress and flicker-free completion handoff.
onEvent(ev => {
  if (ev.type === 'upload') {
    const d = ev.data;
    const item = items.find(u => u.id === d.uploadId);
    if (!item || item.state !== 'uploading') return;
    if (d.stage === 'done') {
      item.doneMsgId = d.msgId;
      if (d.msgId && item.isPhoto) seedMediaBlob(msgURL({ chatId: d.chatId, id: d.msgId }, 'media'), item.file);
      updateItem(item.id, { phase: 'finalizing', progress: 100, uploadedBytes: item.totalBytes });
      return;
    }
    const tot = d.total > 0 ? d.total : item.totalBytes;
    const frac = tot > 0 ? Math.min(1, Math.max(0, d.uploaded / tot)) : 0;
    // Map Telegram network upload to 30..95% (browser -> server is 0..30%, finalizing is 96..100%)
    const nextPct = d.stage === 'finalizing' ? 96 : Math.round(30 + frac * 65);
    updateItem(item.id, {
      phase: d.stage === 'finalizing' ? 'finalizing' : 'network',
      progress: Math.max(item.progress, nextPct),
      uploadedBytes: d.uploaded,
      totalBytes: tot,
    });
  } else if (ev.type === 'message' && ev.data.fromMe && ev.data.media) {
    const m = ev.data;
    const match = items.find(u =>
      u.chatId === m.chatId &&
      (u.topic || 0) === (m.topic || 0) &&
      u.state === 'uploading' &&
      (u.doneMsgId === m.id || (
        (u.phase === 'network' || u.phase === 'finalizing') &&
        ((u.isPhoto && m.media === 'photo') || (!u.isPhoto && m.media !== 'sticker'))
      ))
    );
    if (match) finishItem(match, m);
  }
});

let seq = 0;

/** Queues one or more files for sequential upload in a chat. Returns the created upload items. */
export function enqueueMedia(
  chat: Chat,
  topic: number,
  files: File[],
  isPhoto: (f: File) => boolean,
  caption: string,
  replyTo: Message | null,
): MediaUpload[] {
  const now = Math.floor(Date.now() / 1000);
  const created: InternalUpload[] = files.map((file, i) => {
    const photo = isPhoto(file);
    return {
      id: 'pending-media-' + Date.now().toString(36) + '-' + (++seq),
      chatId: chat.id,
      topic: topic || 0,
      network: chat.network,
      file,
      isPhoto: photo,
      caption: i === 0 ? caption : '',
      replyToId: i === 0 ? replyTo?.id : undefined,
      replySender: i === 0 && replyTo ? (replyTo.fromMe ? 'You' : replyTo.sender) : undefined,
      replyText: i === 0 ? replyTo?.text.slice(0, 240) : undefined,
      ts: now,
      previewUrl: photo ? URL.createObjectURL(file) : '',
      state: 'queued',
      phase: 'queued',
      progress: 0,
      uploadedBytes: 0,
      totalBytes: file.size,
    };
  });
  items = [...items, ...created];
  notify();
  void pumpChat(chat.id);
  return created;
}

/** Cancels a queued or in-flight upload, or discards a failed one. */
export function cancelMedia(id: string) {
  const item = items.find(u => u.id === id);
  if (!item) return;
  item.settled = true;
  if (item.xhr) {
    try { item.xhr.abort(); } catch { /* ignore */ }
  }
  removeItem(id);
  void pumpChat(item.chatId);
}

/** Cancels all queued and in-flight uploads in a chat (optionally scoped to a topic). */
export function cancelChatMedia(chatId: string, topic = 0) {
  const targets = items.filter(u => u.chatId === chatId && (u.topic || 0) === (topic || 0) && u.state !== 'failed');
  for (const u of targets) {
    u.settled = true;
    if (u.xhr) {
      try { u.xhr.abort(); } catch { /* ignore */ }
    }
    if (u.previewUrl) URL.revokeObjectURL(u.previewUrl);
  }
  const drop = new Set(targets.map(u => u.id));
  items = items.filter(u => !drop.has(u.id));
  notify();
}

/** Retries a failed upload (places it back in the queue). */
export function retryMedia(id: string) {
  const item = items.find(u => u.id === id);
  if (!item || item.state !== 'failed') return;
  updateItem(id, { state: 'queued', phase: 'queued', progress: 0, uploadedBytes: 0, error: undefined, settled: false, doneMsgId: undefined });
  void pumpChat(item.chatId);
}

/** Retries all failed uploads in a chat. */
export function retryChatFailed(chatId: string, topic = 0) {
  let changed = false;
  items = items.map(u => {
    if (u.chatId === chatId && (u.topic || 0) === (topic || 0) && u.state === 'failed') {
      changed = true;
      return { ...u, state: 'queued', phase: 'queued', progress: 0, uploadedBytes: 0, error: undefined, settled: false, doneMsgId: undefined };
    }
    return u;
  });
  if (changed) {
    notify();
    void pumpChat(chatId);
  }
}

async function pumpChat(chatId: string) {
  if (runningChats.has(chatId)) return;
  runningChats.add(chatId);
  try {
    for (;;) {
      const next = items.find(u => u.chatId === chatId && u.state === 'queued');
      if (!next) return;
      await sendOne(next);
    }
  } finally {
    runningChats.delete(chatId);
  }
}

function sendOne(item: InternalUpload): Promise<void> {
  return new Promise(resolve => {
    const xhr = new XMLHttpRequest();
    const hasFinalizing = !!netUI(item.network).finalizingLabel;
    const transferCap = hasFinalizing ? 30 : 85;
    updateItem(item.id, { state: 'uploading', phase: 'transfer', progress: 2, error: undefined, xhr });

    const form = new FormData();
    if (item.isPhoto) form.append('image', item.file, item.file.name);
    else form.append('file', item.file, item.file.name);
    form.append('text', item.caption);
    form.append('topic', String(item.topic || 0));
    if (item.replyToId) form.append('replyTo', item.replyToId);
    form.append('uploadId', item.id);

    xhr.upload.onprogress = e => {
      if (item.settled || !e.lengthComputable || e.total <= 0) return;
      const frac = Math.min(1, Math.max(0, e.loaded / e.total));
      const pct = Math.max(2, Math.round(frac * transferCap));
      const cur = items.find(u => u.id === item.id);
      if (!cur || cur.phase !== 'transfer') return;
      updateItem(item.id, { progress: Math.max(cur.progress, pct), uploadedBytes: e.loaded, totalBytes: e.total });
    };

    xhr.upload.onload = () => {
      if (item.settled) return;
      const cur = items.find(u => u.id === item.id);
      if (!cur || cur.phase !== 'transfer') return;
      updateItem(item.id, {
        phase: hasFinalizing ? 'network' : 'finalizing',
        progress: Math.max(cur.progress, hasFinalizing ? 30 : 90),
      });
    };

    xhr.onload = () => {
      if (item.settled) { resolve(); return; }
      if (xhr.status === 401) {
        location.replace('/login');
        resolve();
        return;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const msg = JSON.parse(xhr.responseText) as Message;
          finishItem(item, msg);
        } catch {
          removeItem(item.id);
        }
        resolve();
        return;
      }
      const msg = extractError(xhr.responseText, xhr.status, xhr.statusText);
      updateItem(item.id, { state: 'failed', phase: 'queued', progress: 0, error: msg, xhr: undefined });
      toast('Upload failed: ' + msg, { kind: 'error' });
      resolve();
    };

    xhr.onerror = () => {
      if (item.settled) { resolve(); return; }
      const msg = 'Connection lost while uploading';
      updateItem(item.id, { state: 'failed', phase: 'queued', progress: 0, error: msg, xhr: undefined });
      toast('Upload failed: ' + msg, { kind: 'error' });
      resolve();
    };

    xhr.onabort = () => {
      resolve();
    };

    xhr.open('POST', chatURL(item.chatId, '/send'));
    xhr.setRequestHeader('X-Session', SESSION);
    xhr.send(form);
  });
}

function extractError(body: string, status: number, statusText: string): string {
  const b = (body || '').trim();
  if (/^<(!doctype|html)/i.test(b)) {
    const title = /<title>([^<]*)<\/title>/i.exec(b)?.[1]?.trim();
    return `HTTP ${status}${title ? ': ' + title : ''} (server unreachable; retry)`;
  }
  return (b.length > 200 ? b.slice(0, 200) + '…' : b) || statusText || `HTTP ${status}`;
}

/** Human-readable status label for an upload item. */
export function uploadStatusLabel(u: MediaUpload, queueIndex?: number, queueTotal?: number): string {
  if (u.state === 'failed') return u.error ? 'Not sent: ' + u.error : 'Not sent';
  if (u.state === 'queued') {
    return queueIndex && queueTotal && queueTotal > 1 ? `Queued (${queueIndex} of ${queueTotal})` : 'Queued…';
  }
  if (u.phase === 'finalizing') return (netUI(u.network).finalizingLabel as string) || 'Sending…';
  if (u.phase === 'network') return `Uploading to Telegram… ${u.progress}%`;
  return `Uploading… ${u.progress}%`;
}
