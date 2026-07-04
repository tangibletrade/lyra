import React from "react";
import * as Remotion from "remotion";
import { Img, OffthreadVideo, Video, getRemotionEnvironment } from "remotion";
import { transform } from "sucrase";
import type { AssetRef } from "../types.js";
import type { LyraProjectInfo, LyraProjectStyle } from "../lyra-context.js";

/**
 * Dynamic motion-graphic runtime.
 *
 * A MotionGraphicItem.code string is TSX source that default-exports a React
 * component. We:
 *   1. transform TSX -> CommonJS in-memory with `sucrase`
 *      (transforms: ["typescript","jsx"]),
 *   2. eval it via `new Function("exports","require","module","React",
 *      "Remotion","Lyra", compiled)` — pure JS, so it works identically in the
 *      browser @remotion/player and the node @remotion/renderer,
 *   3. resolve `require(...)` against a strict whitelist ("react","remotion"
 *      and their aliases) — anything else throws a friendly error,
 *   4. cache the compiled component keyed by the code string (module-level Map).
 *
 * The `Lyra` scope object handed to user code is {assets, project, style,
 * AssetVideo, AssetImg}. AssetVideo/AssetImg are ready-made components that take
 * an `assetId` (plus style/className/trim props) and resolve `src` from the
 * asset map, rendering Remotion OffthreadVideo/Video/Img exactly like the
 * built-in item views.
 *
 * Compile OR render failures never crash the composition: `MotionGraphicRuntime`
 * wraps rendering in an error boundary and renders a red-bordered labeled
 * placeholder instead.
 */

/* -------------------------------------------------------------------------- */
/* require() whitelist                                                        */
/* -------------------------------------------------------------------------- */

const REQUIRE_WHITELIST: Record<string, unknown> = {
  react: React,
  React: React,
  remotion: Remotion,
  Remotion: Remotion,
};

function scopedRequire(id: string): unknown {
  if (Object.prototype.hasOwnProperty.call(REQUIRE_WHITELIST, id)) {
    return REQUIRE_WHITELIST[id];
  }
  throw new Error(
    `import "${id}" is not allowed in motion-graphic code. ` +
      `Only "react" and "remotion" can be imported (use hooks from "remotion" ` +
      `like useCurrentFrame, interpolate, spring; embed media via ` +
      `Lyra.AssetVideo / Lyra.AssetImg).`,
  );
}

/* -------------------------------------------------------------------------- */
/* Lyra scope object                                                          */
/* -------------------------------------------------------------------------- */

/** Shared props accepted by AssetVideo / AssetImg. */
interface AssetCommonProps {
  assetId: string;
  style?: React.CSSProperties;
  className?: string;
}
interface AssetVideoProps extends AssetCommonProps {
  /** Seconds into the source where playback begins (maps to startFrom frames). */
  trimStart?: number;
  /** Seconds into the source where playback ends (maps to endAt frames). */
  trimEnd?: number;
  volume?: number;
  playbackRate?: number;
  muted?: boolean;
}

/** The `Lyra` object injected into user motion-graphic code. */
export interface LyraScope {
  assets: Record<string, AssetRef>;
  project: LyraProjectInfo;
  style?: LyraProjectStyle;
  AssetVideo: React.FC<AssetVideoProps>;
  AssetImg: React.FC<AssetCommonProps>;
}

const MISSING_ASSET_STYLE: React.CSSProperties = {
  width: "100%",
  height: "100%",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  background: "#1a1a1f",
  color: "#8a8a99",
  fontFamily: "monospace",
  fontSize: 24,
};

/** Build the AssetVideo/AssetImg components bound to a specific asset map. */
function buildAssetComponents(assets: Record<string, AssetRef>): {
  AssetVideo: React.FC<AssetVideoProps>;
  AssetImg: React.FC<AssetCommonProps>;
} {
  const defaultMedia: React.CSSProperties = {
    width: "100%",
    height: "100%",
    objectFit: "contain",
  };

  const AssetVideo: React.FC<AssetVideoProps> = ({
    assetId,
    style,
    className,
    trimStart,
    trimEnd,
    volume,
    playbackRate,
    muted,
  }) => {
    const cfg = Remotion.useVideoConfig();
    const asset = assets[assetId];
    if (!asset) {
      return <div style={MISSING_ASSET_STYLE}>missing asset: {assetId}</div>;
    }
    const startFrom =
      trimStart != null ? Math.round(trimStart * cfg.fps) : undefined;
    const endAt = trimEnd != null ? Math.round(trimEnd * cfg.fps) : undefined;
    const common = {
      src: asset.src,
      startFrom,
      endAt,
      volume: muted ? 0 : volume ?? 1,
      playbackRate: playbackRate ?? 1,
      className,
      style: { ...defaultMedia, ...style },
    };
    // OffthreadVideo when rendering (crisp/seek-accurate), Video in the player.
    if (getRemotionEnvironment().isRendering) {
      return <OffthreadVideo {...common} />;
    }
    return <Video {...common} pauseWhenBuffering />;
  };

  const AssetImg: React.FC<AssetCommonProps> = ({
    assetId,
    style,
    className,
  }) => {
    const asset = assets[assetId];
    if (!asset) {
      return <div style={MISSING_ASSET_STYLE}>missing asset: {assetId}</div>;
    }
    return (
      <Img
        src={asset.src}
        className={className}
        style={{ ...defaultMedia, ...style }}
      />
    );
  };

  return { AssetVideo, AssetImg };
}

/* -------------------------------------------------------------------------- */
/* Compile pipeline + cache                                                   */
/* -------------------------------------------------------------------------- */

/** A user component, as exported from compiled code. Receives item.props. */
export type UserMotionComponent = React.ComponentType<Record<string, unknown>>;

/**
 * A compiled module factory: given the per-render `Lyra` scope, it evaluates the
 * user code and returns the default-exported component. The heavy work (sucrase
 * transform + `new Function`) happens once at compile time; the factory is a
 * cheap closure that only re-binds `Lyra` and reads `module.exports.default`.
 */
export type MotionGraphicFactory = (Lyra: LyraScope) => UserMotionComponent;

interface CompileOk {
  ok: true;
  factory: MotionGraphicFactory;
}
interface CompileErr {
  ok: false;
  error: string;
}
export type CompileResult = CompileOk | CompileErr;

/** Signature of the function `new Function(...)` builds from compiled code. */
type GeneratedModuleFn = (
  exports: Record<string, unknown>,
  requireFn: (id: string) => unknown,
  moduleObj: { exports: Record<string, unknown> },
  ReactArg: typeof React,
  RemotionArg: typeof Remotion,
  LyraArg: LyraScope,
) => void;

/** Module-level cache keyed by the raw code string. */
const compileCache = new Map<string, CompileResult>();

/**
 * Compile a TSX motion-graphic source string into a module factory.
 *
 * Exported for engine-side validation (`compileMotionGraphic`). Never throws:
 * returns a discriminated result so callers can surface the friendly error.
 * The returned factory (and the component it yields) may still throw at eval /
 * render time — the runtime's error boundary + a try/catch on the factory
 * handle that.
 *
 * The `Lyra` scope object is injected as a named parameter of the generated
 * function, so user code can reference `Lyra.AssetVideo` etc. as a free
 * identifier per the spec contract. We re-run the tiny generated function with
 * the live scope on each distinct scope (memoized by the runtime), rather than
 * baking a fixed scope in at compile time.
 */
export function compileMotionGraphic(code: string): CompileResult {
  const cached = compileCache.get(code);
  if (cached) return cached;

  let result: CompileResult;
  try {
    // 1. TSX -> CommonJS. The "imports" transform rewrites ESM import/export
    //    into require/module.exports so the code runs under `new Function`
    //    (which is a CJS-ish sandbox, not an ES module). Pure JS string, so it
    //    is isomorphic across the player (browser) and renderer (node).
    const { code: compiled } = transform(code, {
      transforms: ["typescript", "jsx", "imports"],
      production: true,
      // sucrase emits `Object.defineProperty(exports,"__esModule",...)` etc.;
      // keep interop so `import X from "remotion"` (default) works.
    });

    // 2. Build the generator function ONCE. `require` is whitelisted; React /
    //    Remotion / Lyra are injected as globals.
    const generated = new Function(
      "exports",
      "require",
      "module",
      "React",
      "Remotion",
      "Lyra",
      compiled,
    ) as GeneratedModuleFn;

    // 3. A quick dry-run with a stub scope validates that the module evaluates
    //    and default-exports a function (surfacing compile-shape errors up
    //    front, e.g. a disallowed import at module top-level or no default).
    const probe = runModule(generated, STUB_SCOPE);
    if (typeof probe !== "function") {
      result = {
        ok: false,
        error:
          "motion-graphic code must `export default` a React component " +
          `(got ${probe === undefined ? "no default export" : typeof probe}).`,
      };
    } else {
      const factory: MotionGraphicFactory = (Lyra) => {
        const exported = runModule(generated, Lyra);
        if (typeof exported !== "function") {
          // Should not happen (probe passed), but stay defensive.
          throw new Error("motion-graphic default export is not a component");
        }
        return exported as UserMotionComponent;
      };
      result = { ok: true, factory };
    }
  } catch (err) {
    result = { ok: false, error: friendlyError(err) };
  }

  compileCache.set(code, result);
  return result;
}

/** Run a generated module function and return its default export. */
function runModule(generated: GeneratedModuleFn, Lyra: LyraScope): unknown {
  const moduleObj: { exports: Record<string, unknown> } = { exports: {} };
  generated(moduleObj.exports, scopedRequire, moduleObj, React, Remotion, Lyra);
  return moduleObj.exports.default;
}

/** A do-nothing scope used only for the compile-time probe. */
const STUB_SCOPE: LyraScope = {
  assets: {},
  project: { id: "", name: "", fps: 30, width: 1920, height: 1080 },
  style: undefined,
  AssetVideo: () => null,
  AssetImg: () => null,
};

function friendlyError(err: unknown): string {
  if (err instanceof Error) return err.message;
  try {
    return String(err);
  } catch {
    return "unknown error";
  }
}

/* -------------------------------------------------------------------------- */
/* Error boundary + placeholder                                               */
/* -------------------------------------------------------------------------- */

export const ErrorPlaceholder: React.FC<{ label: string; message: string }> = ({
  label,
  message,
}) => (
  <div
    style={{
      position: "absolute",
      inset: 0,
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      padding: "4%",
    }}
  >
    <div
      style={{
        maxWidth: "80%",
        border: "3px solid #ff3b3b",
        borderRadius: 12,
        background: "rgba(30,6,6,0.9)",
        color: "#ffd9d9",
        fontFamily: "monospace",
        fontSize: 22,
        padding: "20px 26px",
        boxShadow: "0 0 0 1px rgba(255,59,59,0.4)",
      }}
    >
      <div style={{ color: "#ff6b6b", fontWeight: 800, marginBottom: 8 }}>
        Motion Graphic error
      </div>
      <div style={{ color: "#ff9d9d", fontSize: 16, marginBottom: 6 }}>
        {label}
      </div>
      <div style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
        {message}
      </div>
    </div>
  </div>
);

interface BoundaryProps {
  label: string;
  children: React.ReactNode;
}
interface BoundaryState {
  error: string | null;
}

/**
 * Catches render-time errors thrown by dynamic user components (bad hooks,
 * runtime exceptions) and swaps in the red placeholder so the composition never
 * crashes. Compile errors are handled before this via CompileResult.
 */
export class MotionGraphicErrorBoundary extends React.Component<
  BoundaryProps,
  BoundaryState
> {
  constructor(props: BoundaryProps) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(err: unknown): BoundaryState {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  override render(): React.ReactNode {
    if (this.state.error != null) {
      return (
        <ErrorPlaceholder label={this.props.label} message={this.state.error} />
      );
    }
    return this.props.children;
  }
}

/* -------------------------------------------------------------------------- */
/* Runtime component                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Renders a dynamic motion graphic from a code string. Compiles (cached),
 * builds the Lyra scope, and renders inside an error boundary.
 */
export const MotionGraphicRuntime: React.FC<{
  itemId: string;
  code: string;
  props: Record<string, unknown>;
  assets: Record<string, AssetRef>;
  project: LyraProjectInfo;
  style?: LyraProjectStyle;
}> = ({ itemId, code, props, assets, project, style }) => {
  const compiled = React.useMemo(() => compileMotionGraphic(code), [code]);

  // Build the Lyra scope, memoized so user code is only re-evaluated when the
  // inputs actually change (not every frame).
  const lyra = React.useMemo<LyraScope>(() => {
    const { AssetVideo, AssetImg } = buildAssetComponents(assets);
    return { assets, project, style, AssetVideo, AssetImg };
  }, [assets, project, style]);

  // Resolve the user component from the factory, memoized on scope identity.
  const resolved = React.useMemo<
    { Component: UserMotionComponent } | { error: string }
  >(() => {
    if (!compiled.ok) return { error: compiled.error };
    try {
      return { Component: compiled.factory(lyra) };
    } catch (err) {
      return { error: friendlyError(err) };
    }
  }, [compiled, lyra]);

  if ("error" in resolved) {
    return (
      <ErrorPlaceholder
        label={`motionGraphic ${itemId} (compile)`}
        message={resolved.error}
      />
    );
  }

  const { Component } = resolved;
  return (
    <div style={{ position: "absolute", inset: 0 }}>
      <MotionGraphicErrorBoundary label={`motionGraphic ${itemId} (render)`}>
        <Component {...props} />
      </MotionGraphicErrorBoundary>
    </div>
  );
};
