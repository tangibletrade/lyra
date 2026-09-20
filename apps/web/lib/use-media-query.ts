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

/**
 * Phone-sized viewport — the editor switches to the stacked shell below this.
 *
 * Two clauses, because width alone gets foldables wrong. A Z Fold unfolded is
 * ~884px CSS: wider than a phone breakpoint, but still a handheld with no
 * cursor, and the three-column desktop shell is unusable on it (the timeline
 * overlaps the preview and the canvas overflows). So: anything genuinely narrow
 * OR any coarse-pointer device up to tablet width gets the stacked shell. The
 * `pointer: coarse` half is what keeps a 900px-wide *desktop browser window* on
 * the desktop layout, where it belongs.
 */
export function useIsMobile(): boolean {
  return useMediaQuery(
    "(max-width: 767px), (max-width: 1024px) and (pointer: coarse)",
  );
}

/**
 * Touch/stylus as the primary input. Drives hit-target sizing rather than
 * layout — a touchscreen laptop is `coarse` but not mobile, and still wants
 * fat trim handles.
 */
export function useIsCoarsePointer(): boolean {
  return useMediaQuery("(pointer: coarse)");
}
