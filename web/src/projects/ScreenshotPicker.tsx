// Screenshots attached to a task or an agent prompt: paste, drop or pick images; thumbnails.
import { useEffect, useMemo } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { postForm } from '../core/api';
import { setState, toast } from '../core/store';
import './shotpicker.css';

export const SHOT_ACCEPT = 'image/png,image/jpeg,image/gif,image/webp';
const SHOT_TYPE = /^image\/(png|jpeg|gif|webp)$/;
const SHOT_EXT = /\.(png|jpe?g|gif|webp)$/i;
const ANY_IMG_EXT = /\.(png|jpe?g|gif|webp|bmp|tiff?|heic|avif)$/i;
const MAX_SHOTS = 10;

function isSupportedShot(f: File): boolean {
  return SHOT_TYPE.test(f.type) || (!f.type && SHOT_EXT.test(f.name));
}

function looksLikeImage(f: File): boolean {
  return f.type.startsWith('image/') || (!f.type && ANY_IMG_EXT.test(f.name));
}

function toPng(f: File): Promise<File | null> {
  return new Promise(resolve => {
    const url = URL.createObjectURL(f);
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth || img.width;
        c.height = img.naturalHeight || img.height;
        const ctx = c.getContext('2d');
        if (!ctx || !c.width || !c.height) { URL.revokeObjectURL(url); resolve(null); return; }
        ctx.drawImage(img, 0, 0);
        c.toBlob(blob => {
          URL.revokeObjectURL(url);
          if (!blob) { resolve(null); return; }
          const base = (f.name || 'screenshot').replace(/\.[^.]+$/, '');
          resolve(new File([blob], base + '.png', { type: 'image/png', lastModified: f.lastModified || Date.now() }));
        }, 'image/png');
      } catch {
        URL.revokeObjectURL(url);
        resolve(null);
      }
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
    img.src = url;
  });
}

export function filterShots(list: File[], current: File[]): File[] | null {
  const imgs = list.filter(isSupportedShot);
  if (imgs.length < list.length) toast('Only PNG, JPEG, GIF, or WebP screenshots can be attached');
  if (!imgs.length) return null;
  const next = [...current, ...imgs];
  if (next.length > MAX_SHOTS) toast(`Up to ${MAX_SHOTS} screenshots at a time`);
  return next.slice(0, MAX_SHOTS);
}

/** Accept pasted/dropped/picked images, converting non-standard clipboard image formats (e.g. TIFF/BMP) to PNG. */
export function addShots(list: File[], setShots: Dispatch<SetStateAction<File[]>>) {
  if (!list.length) return;
  if (list.every(isSupportedShot)) {
    setShots(cur => filterShots(list, cur) ?? cur);
    return;
  }
  void (async () => {
    const out: File[] = [];
    let rejected = 0;
    for (const f of list) {
      if (isSupportedShot(f)) {
        out.push(f);
      } else if (looksLikeImage(f)) {
        const png = await toPng(f);
        if (png) out.push(png);
        else rejected++;
      } else {
        rejected++;
      }
    }
    if (rejected > 0) toast('Only PNG, JPEG, GIF, or WebP screenshots can be attached');
    if (!out.length) return;
    setShots(cur => {
      const next = [...cur, ...out];
      if (next.length > MAX_SHOTS) toast(`Up to ${MAX_SHOTS} screenshots at a time`);
      return next.slice(0, MAX_SHOTS);
    });
  })();
}

export function clipboardShots(e: React.ClipboardEvent): File[] {
  const files: File[] = [];
  for (const item of [...(e.clipboardData.items || [])]) {
    if (item.kind !== 'file') continue;
    const f = item.getAsFile();
    if (f && (item.type.startsWith('image/') || looksLikeImage(f))) files.push(f);
  }
  if (!files.length) files.push(...[...e.clipboardData.files].filter(looksLikeImage));
  return files;
}

export async function uploadAgentShots(files: File[]): Promise<string[]> {
  if (!files.length) return [];
  const form = new FormData();
  for (const f of files) form.append('image', f, f.name || 'screenshot.png');
  const res = await postForm<{ paths: string[] }>('/api/agents/upload', form);
  return res.paths || [];
}

export function joinWithShots(text: string, paths: string[]): string {
  const t = text.trim();
  if (!paths.length) return t;
  const refs = paths.join('\n');
  return t ? t + '\n\n' + refs : refs;
}

function ShotThumb({ file, onRemove }: { file: File; onRemove: () => void }) {
  const url = useMemo(() => URL.createObjectURL(file), [file]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);
  return (
    <div className="pj-shot" title={file.name || 'Screenshot'}>
      <img src={url} alt={file.name || 'Screenshot'} onClick={() => setState({ viewer: url })} />
      <button type="button" className="pj-shot-x" title="Remove screenshot" aria-label={'Remove ' + (file.name || 'screenshot')} onClick={onRemove}>✕</button>
    </div>
  );
}

export function ShotStrip({ files, onRemove, onClear, hint }: {
  files: File[]; onRemove: (i: number) => void; onClear: () => void; hint?: string;
}) {
  if (!files.length) return null;
  const label = files.length === 1 ? '1 screenshot' : files.length + ' screenshots';
  return (
    <div className="pj-shots">
      <div className="pj-shot-list">
        {files.map((f, i) => <ShotThumb key={i + ':' + f.name + f.size + f.lastModified} file={f} onRemove={() => onRemove(i)} />)}
      </div>
      <div className="pj-shot-foot">
        <span>{hint ? label + ' — ' + hint : label}</span>
        {files.length > 1 && <button type="button" className="pj-shot-clear" onClick={onClear}>Remove all</button>}
      </div>
    </div>
  );
}
