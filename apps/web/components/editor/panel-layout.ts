"use client";
import * as React from "react";

/**
 * Panel layout state (item 4 — panel splitters).
 *
 * Persists the four resizable dimensions to localStorage and exposes a
 * rAF-throttled setter so drags don't thrash layout. Values are clamped to
 * min/max on read and write. Double-click a splitter → reset that dimension.
 */

export interface PanelLayout {
  /** Left panel (Footage/Ref/Script) width in px. */
  left: number;
  /** Inspector width in px. */
  inspector: number;
  /** Timeline height in px. */
  timeline: number;
  /**
   * Put the preview in the FIRST column and the Footage/Script panel second.
   *
   * The preview normally sits in the centre stack, which is squeezed between
   * two side panels — fine for trimming, poor for judging a 9:16 frame, and
   * worse when you are reading the Script panel and glancing at the picture
   * across the whole window. Swapping puts the two next to each other.
   */
  previewFirst: boolean;
}

export const PANEL_DEFAULTS: PanelLayout = {
  left: 264,
  inspector: 300,
  timeline: 320,
  previewFirst: false,
};

/** The resizable dimensions — `previewFirst` is a flag, not a size. */
export type PanelDim = "left" | "inspector" | "timeline";

export const PANEL_CLAMPS: Record<PanelDim, [number, number]> = {
  left: [200, 460],
  inspector: [240, 520],
  timeline: [180, 640],
};

const KEY = "lyra.panelLayout";

function clampDim(dim: PanelDim, v: number): number {
  const [min, max] = PANEL_CLAMPS[dim];
  return Math.min(max, Math.max(min, Math.round(v)));
}

function load(): PanelLayout {
  if (typeof window === "undefined") return { ...PANEL_DEFAULTS };
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return { ...PANEL_DEFAULTS };
    const parsed = JSON.parse(raw) as Partial<PanelLayout>;
    return {
      left: clampDim("left", parsed.left ?? PANEL_DEFAULTS.left),
      inspector: clampDim("inspector", parsed.inspector ?? PANEL_DEFAULTS.inspector),
      timeline: clampDim("timeline", parsed.timeline ?? PANEL_DEFAULTS.timeline),
      previewFirst: parsed.previewFirst ?? PANEL_DEFAULTS.previewFirst,
    };
  } catch {
    return { ...PANEL_DEFAULTS };
  }
}

export function usePanelLayout() {
  const [layout, setLayout] = React.useState<PanelLayout>(PANEL_DEFAULTS);
  const raf = React.useRef<number | undefined>(undefined);

  // Hydrate from localStorage after mount (avoids SSR mismatch).
  React.useEffect(() => {
    setLayout(load());
  }, []);

  const persist = React.useCallback((next: PanelLayout) => {
    try {
      window.localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      /* ignore quota / private mode */
    }
  }, []);

  /** rAF-throttled live set during a drag (no persist per frame). */
  const setDim = React.useCallback((dim: PanelDim, value: number) => {
    if (raf.current != null) cancelAnimationFrame(raf.current);
    raf.current = requestAnimationFrame(() => {
      setLayout((cur) => ({ ...cur, [dim]: clampDim(dim, value) }));
    });
  }, []);

  /** Commit (persist) the current layout — call on drag end. */
  const commit = React.useCallback(() => {
    setLayout((cur) => {
      persist(cur);
      return cur;
    });
  }, [persist]);

  /** Flip the column order and persist. */
  const togglePreviewFirst = React.useCallback(() => {
    setLayout((cur) => {
      const next = { ...cur, previewFirst: !cur.previewFirst };
      persist(next);
      return next;
    });
  }, [persist]);

  /** Reset one dimension to its default and persist (double-click). */
  const reset = React.useCallback(
    (dim: PanelDim) => {
      setLayout((cur) => {
        const next = { ...cur, [dim]: PANEL_DEFAULTS[dim] };
        persist(next);
        return next;
      });
    },
    [persist],
  );

  React.useEffect(
    () => () => {
      if (raf.current != null) cancelAnimationFrame(raf.current);
    },
    [],
  );

  return { layout, setDim, commit, reset, togglePreviewFirst };
}
