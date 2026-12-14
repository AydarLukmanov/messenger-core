// Incremental rendering for long lists: only the first rows are mounted, more are added as the list is
// scrolled near its end. Mounting all 2000 chat rows took ~115 ms (desktop Chrome; phones several times
// that) on every start, folder switch and search keystroke; the first 80 take a fraction of it.
// Rows keep their normal layout (no absolute positioning), so keyboard navigation, the context menu and
// CSS keep working; End / ArrowDown on the last mounted row grows the window too.
import { useEffect, useState, type RefObject } from 'react';

const FIRST = 80, STEP = 200, MARGIN = 1200; // px from the end at which more rows are added

/** How many of total rows to render in the scroll box; back to the first page when resetKey changes. */
export function useGrowingWindow(box: RefObject<HTMLElement | null>, total: number, resetKey: string): number {
  const [limit, setLimit] = useState(FIRST);
  const [key, setKey] = useState(resetKey);
  if (key !== resetKey) { setKey(resetKey); setLimit(FIRST); } // a new filter or search starts at the top
  const more = limit < total;

  useEffect(() => {
    const el = box.current;
    if (!el || !more) return;
    const check = () => {
      if (el.clientHeight && el.scrollTop + el.clientHeight > el.scrollHeight - MARGIN) setLimit(l => l + STEP);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'End' || e.key === 'PageDown' || e.key === 'ArrowDown') setLimit(l => l + STEP); };
    check(); // a tall screen: fill it
    el.addEventListener('scroll', check, { passive: true });
    el.addEventListener('keydown', onKey);
    return () => { el.removeEventListener('scroll', check); el.removeEventListener('keydown', onKey); };
  }, [box, more, limit]);

  return limit;
}
