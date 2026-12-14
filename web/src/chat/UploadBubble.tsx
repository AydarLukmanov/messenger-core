// In-chat uploading/queued/failed media bubbles and the compact upload queue bar above the composer.
import { memo } from 'react';
import { cancelChatMedia, cancelMedia, retryChatFailed, retryMedia, uploadStatusLabel, type MediaUpload } from '../connection/mediaQueue';
import { clock } from '../core/util';
import { fmtSize } from './Media';

const RING_R = 20;
const RING_C = 2 * Math.PI * RING_R;

/** Renders a pending, uploading, or failed image/file as an outgoing message bubble in the chat. */
export const UploadBubble = memo(function UploadBubble({ u, queueIndex, queueTotal }: {
  u: MediaUpload;
  queueIndex: number;
  queueTotal: number;
}) {
  const pct = Math.max(0, Math.min(100, u.progress));
  const offset = RING_C * (1 - pct / 100);
  const label = uploadStatusLabel(u, queueIndex, queueTotal);
  const icon = u.file.type.startsWith('video/') ? '🎞' : u.file.type.startsWith('audio/') ? '🎵' : u.file.type === 'application/pdf' ? '📕' : '📄';

  return (
    <div data-mid={u.id} className={'m me md-up-msg' + (u.state === 'failed' ? ' md-up-failed' : '')}>
      {(u.replyToId || u.replyText) && (
        <div className="q">
          <span className="qs">{u.replySender || 'Message'}</span>
          <span className="qt">{u.replyText || 'Original message'}</span>
        </div>
      )}
      {u.caption && <div className="md-up-cap">{u.caption}</div>}
      {u.isPhoto ? (
        <div className={'md-photo md-up' + (u.state === 'uploading' ? ' live' : '')}>
          <img className="mv" src={u.previewUrl} alt={u.file.name || 'Photo'} />
          <div className={'md-up-ov' + (u.state === 'failed' ? ' err' : '')}>
            {u.state === 'uploading' && (
              <>
                <div className={'md-up-ring' + (u.phase === 'finalizing' ? ' spin' : '')}>
                  <svg viewBox="0 0 48 48" aria-hidden="true">
                    <circle className="bg" cx="24" cy="24" r={RING_R} />
                    <circle className="fg" cx="24" cy="24" r={RING_R} strokeDasharray={RING_C} strokeDashoffset={offset} />
                  </svg>
                  <button type="button" className="md-up-x" title="Cancel upload" aria-label={'Cancel ' + u.file.name} onClick={() => cancelMedia(u.id)}>✕</button>
                </div>
                <span className="md-up-pill">{label}</span>
              </>
            )}
            {u.state === 'queued' && (
              <div className="md-up-q">
                <span className="md-up-pill">🕓 {label}</span>
                <button type="button" className="md-up-x inline" title="Cancel queued upload" aria-label={'Cancel ' + u.file.name} onClick={() => cancelMedia(u.id)}>✕</button>
              </div>
            )}
            {u.state === 'failed' && <span className="md-up-pill err">⚠ Upload failed</span>}
          </div>
        </div>
      ) : (
        <div className="md-card file md-up-card">
          <span className="md-icon">{icon}</span>
          <div className="md-meta">
            <div className="md-name" title={u.file.name}>{u.file.name}</div>
            <div className="md-sub">{fmtSize(u.totalBytes)} · {label}</div>
            {u.state !== 'failed' && (
              <div className={'md-up-bar' + (u.phase === 'finalizing' ? ' indet' : '')}>
                <i style={{ width: (u.state === 'queued' ? 0 : pct) + '%' }} />
              </div>
            )}
          </div>
          {u.state !== 'failed' && (
            <button type="button" className="md-dl" title="Cancel upload" aria-label={'Cancel ' + u.file.name} onClick={() => cancelMedia(u.id)}>✕</button>
          )}
        </div>
      )}
      <div className="t">
        {clock(u.ts)}
        {u.state !== 'failed' && <span className="tick" title={label} aria-label={label}>🕓</span>}
      </div>
      {u.state === 'failed' && (
        <div className="cv-failed" role="alert">
          <span title={u.error}>⚠ {u.error || 'Not sent'}</span>
          <button type="button" onClick={() => retryMedia(u.id)}>Retry</button>
          <button type="button" title="Drop it: it will not be sent" onClick={() => cancelMedia(u.id)}>Discard</button>
        </div>
      )}
    </div>
  );
});

/** Compact status strip above the composer while this chat has active or failed uploads. */
export function UploadQueueBar({ uploads, chatId, topic }: { uploads: MediaUpload[]; chatId: string; topic: number }) {
  if (!uploads.length) return null;
  const active = uploads.filter(u => u.state !== 'failed');
  const failed = uploads.filter(u => u.state === 'failed');
  const current = active.find(u => u.state === 'uploading') || active[0];

  if (active.length > 0 && current) {
    const pct = current.state === 'uploading' ? current.progress : 0;
    const label = active.length > 1
      ? `Uploading 1 of ${active.length} · ${current.phase === 'finalizing' ? 'Finishing…' : pct + '%'}`
      : uploadStatusLabel(current);
    return (
      <div className="up-bar" role="status" aria-live="polite">
        <span className="up-ic" aria-hidden="true">↑</span>
        <span className="up-txt" title={current.file.name}>{label}</span>
        {failed.length > 0 && <span className="up-err">{failed.length} failed</span>}
        <button type="button" className="up-btn" onClick={() => cancelChatMedia(chatId, topic)}>
          {active.length > 1 ? 'Cancel all' : 'Cancel'}
        </button>
        <div className={'up-track' + (current.phase === 'finalizing' ? ' indet' : '')}>
          <i style={{ width: pct + '%' }} />
        </div>
      </div>
    );
  }

  return (
    <div className="up-bar err" role="alert">
      <span className="up-ic" aria-hidden="true">⚠</span>
      <span className="up-txt">{failed.length === 1 ? '1 upload failed' : `${failed.length} uploads failed`}</span>
      <button type="button" className="up-btn" onClick={() => retryChatFailed(chatId, topic)}>
        {failed.length > 1 ? 'Retry all' : 'Retry'}
      </button>
      <button type="button" className="up-btn" onClick={() => { for (const f of failed) cancelMedia(f.id); }}>
        Dismiss
      </button>
    </div>
  );
}
