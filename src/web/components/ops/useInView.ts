import { useCallback, useState } from 'react';

/**
 * Callback ref + whether the element has come near the viewport yet. Latches
 * true, so lazily loaded content keeps loading once seen.
 */
export function useInView<T extends Element>(rootMargin = '200px'): [(el: T | null) => (() => void) | undefined, boolean] {
  const [seen, setSeen] = useState(false);
  const ref = useCallback(
    (el: T | null) => {
      if (!el || seen) return undefined;
      if (typeof IntersectionObserver === 'undefined') {
        setSeen(true);
        return undefined;
      }
      const io = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) {
            setSeen(true);
            io.disconnect();
          }
        },
        { rootMargin },
      );
      io.observe(el);
      return () => io.disconnect();
    },
    [seen, rootMargin],
  );
  return [ref, seen];
}
