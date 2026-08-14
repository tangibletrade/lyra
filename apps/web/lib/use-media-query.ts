"use client";
import * as React from "react";

/**
 * Media-query hooks for the responsive/touch pass.
 *
 * SSR-safe: every hook starts `false` and settles after mount, so the server
 * always renders the desktop tree and hydration never mismatches. Components
 * that branch on `useIsMobile()` therefore flash desktop-for-one-frame on a
 * phone; the editor shell hides that behind its existing `lyra-settle` fade.
 */
function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = React.useState(false);

  React.useEffect(() => {
    const mql = window.matchMedia(query);
    setMatches(mql.matches);
    const onChange = (e: MediaQueryListEvent) => setMatches(e.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [query]);

  return matches;
}

/** Phone-sized viewport — the editor switches to the stacked shell below this. */
export function useIsMobile(): boolean {
  return useMediaQuery("(max-width: 767px)");
}

/**
 * Touch/stylus as the primary input. Drives hit-target sizing rather than
 * layout — a touchscreen laptop is `coarse` but not mobile, and still wants
 * fat trim handles.
 */
export function useIsCoarsePointer(): boolean {
  return useMediaQuery("(pointer: coarse)");
}
