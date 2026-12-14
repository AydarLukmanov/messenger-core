// Full screen for the whole app: whether the browser allows it, a hook that follows the current state, and a toggle.
import { useEffect, useState } from 'react';

type Doc = Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => Promise<void> | void; webkitFullscreenEnabled?: boolean };
type El = HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void };

const doc = () => document as Doc;

/** False where pages can't go full screen (iPhone Safari, some embedded views). */
export const fullscreenSupported = () => typeof document !== 'undefined' && !!(doc().fullscreenEnabled || doc().webkitFullscreenEnabled);

const current = () => !!(doc().fullscreenElement || doc().webkitFullscreenElement);

export function toggleFullscreen() {
  const d = doc(), el = document.documentElement as El;
  try {
    if (current()) void (d.exitFullscreen ? d.exitFullscreen() : d.webkitExitFullscreen?.())?.catch?.(() => {});
    else void (el.requestFullscreen ? el.requestFullscreen() : el.webkitRequestFullscreen?.())?.catch?.(() => {});
  } catch { /* refused by the browser */ }
}

/** True while the app is full screen (also when Esc or the browser left it). */
export function useFullscreen() {
  const [on, setOn] = useState(current);
  useEffect(() => {
    const f = () => setOn(current());
    document.addEventListener('fullscreenchange', f);
    document.addEventListener('webkitfullscreenchange', f);
    return () => { document.removeEventListener('fullscreenchange', f); document.removeEventListener('webkitfullscreenchange', f); };
  }, []);
  return on;
}
