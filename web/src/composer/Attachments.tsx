import { useEffect, useMemo } from 'react';

// Files waiting in the composer: picture thumbnails and file chips, each with its own ✕.

export const MAX_ATTACH = 10;

export function formatBytes(n: number) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}

function Item({ f, photo, onRemove }: { f: File; photo: boolean; onRemove: () => void }) {
  const url = useMemo(() => (photo ? URL.createObjectURL(f) : ''), [f, photo]);
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
  const icon = f.type.startsWith('video/') ? '🎬' : f.type.startsWith('audio/') ? '🎵' : f.type.startsWith('image/') ? '🖼️' : '📄';
  return (
    <div className={'at-item' + (photo ? ' photo' : '')} title={f.name + ' · ' + formatBytes(f.size)}>
      {photo ? <img alt={f.name} src={url} /> : <span className="at-file"><span className="at-ic">{icon}</span><span className="at-name">{f.name}</span><span className="at-size">{formatBytes(f.size)}</span></span>}
      <button type="button" className="at-x" title="Remove" aria-label={'Remove ' + f.name} onMouseDown={e => e.preventDefault()} onClick={onRemove}>✕</button>
    </div>
  );
}

export function Attachments({ files, isPhoto, caption, onRemove, onClear }: {
  files: File[]; isPhoto: (f: File) => boolean; caption: boolean; onRemove: (i: number) => void; onClear: () => void;
}) {
  if (!files.length) return null;
  return (
    <div id="attach" className="at-list">
      <div className="at-items">
        {files.map((f, i) => <Item key={i + ':' + f.name + f.size + f.lastModified} f={f} photo={isPhoto(f)} onRemove={() => onRemove(i)} />)}
      </div>
      <div className="at-foot">
        <span className="cv-attnote">
          {files.length > 1 ? files.length + ' files, sent one after another' : ''}
          {files.length > 1 ? ' · ' : ''}{caption ? (files.length > 1 ? 'the text goes with the first as its caption' : 'with caption') : 'add a caption (optional)'}
        </span>
        {files.length > 1 && <button type="button" className="at-clear" onClick={onClear}>Remove all</button>}
      </div>
    </div>
  );
}
