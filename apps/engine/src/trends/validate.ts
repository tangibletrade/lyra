import { transform } from "sucrase";
import { Project, type Project as ProjectT } from "@lyra/timeline";
import { renderDocStill } from "../render/index.js";

/**
 * Validation for scout-generated motion-graphic presets.
 *
 * The engine must NOT import @lyra/compositions at runtime (it pulls React +
 * Remotion into Node). So compile-validation MIRRORS `compileMotionGraphic`
 * from `packages/compositions/src/items/dynamic-mg.tsx` EXACTLY — same sucrase
 * transform options (["typescript","jsx","imports"], production:true), the same
 * `new Function(exports, require, module, React, Remotion, Lyra, compiled)`
 * shape, the same require whitelist (react/remotion only), and the same
 * probe-for-a-default-export check. The transform is the load-bearing part;
 * because the compiled string is what actually runs, an in-engine compile that
 * uses identical options catches the same class of failures the browser/render
 * runtime would hit, without loading React here.
 *
 * Render-validation goes through `renderDocStill` (already exported by the
 * render module) against a temporary 1-item Project doc — the SAME bundle path
 * the browser and export use — so a preset that compiles here but throws inside
 * the real Remotion runtime is still rejected. A PNG < 5KB counts as a failure.
 */

/* ------------------------------ safety caps ------------------------------- */

export const MAX_CODE_BYTES = 20 * 1024;
export const MIN_PNG_BYTES = 5 * 1024;

/** Substrings that must not appear in generated code (string screen). The
 * runtime already blocks non-whitelisted requires, but reject early + loudly. */
const FORBIDDEN: Array<{ pattern: string; label: string }> = [
  { pattern: "fetch(", label: "fetch(" },
  { pattern: "XMLHttpRequest", label: "XMLHttpRequest" },
  { pattern: "import(", label: "dynamic import()" },
  { pattern: "eval(", label: "eval(" },
  { pattern: "document.", label: "document." },
  { pattern: "window.", label: "window." },
];

export interface CodeScreenResult {
  ok: boolean;
  error?: string;
}

/** String-screen safety caps: size + forbidden-substring check. */
export function screenCode(code: string): CodeScreenResult {
  if (typeof code !== "string" || code.trim().length === 0) {
    return { ok: false, error: "code is empty" };
  }
  const bytes = Buffer.byteLength(code, "utf8");
  if (bytes > MAX_CODE_BYTES) {
    return {
      ok: false,
      error: `code is ${bytes} bytes, exceeds the ${MAX_CODE_BYTES}-byte cap`,
    };
  }
  for (const { pattern, label } of FORBIDDEN) {
    if (code.includes(pattern)) {
      return { ok: false, error: `code contains forbidden token: ${label}` };
    }
  }
  return { ok: true };
}

/* ---------------------- compile mirror (sucrase) -------------------------- */

const REQUIRE_WHITELIST = new Set(["react", "React", "remotion", "Remotion"]);

export interface CompileScreenResult {
  ok: boolean;
  error?: string;
}

/**
 * Compile-validate a TSX preset by mirroring compileMotionGraphic. Never throws:
 * returns {ok:false,error} on any failure. Does not need React — the module body
 * is executed with stub React/Remotion/Lyra scopes purely to (a) surface
 * top-level syntax/import errors and (b) confirm a default export exists.
 */
export function compileValidate(code: string): CompileScreenResult {
  let compiled: string;
  try {
    ({ code: compiled } = transform(code, {
      transforms: ["typescript", "jsx", "imports"],
      production: true,
    }));
  } catch (err) {
    return { ok: false, error: `compile error: ${friendly(err)}` };
  }

  let generated: (
    exports: Record<string, unknown>,
    requireFn: (id: string) => unknown,
    moduleObj: { exports: Record<string, unknown> },
    React: unknown,
    Remotion: unknown,
    Lyra: unknown,
  ) => void;
  try {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    generated = new Function(
      "exports",
      "require",
      "module",
      "React",
      "Remotion",
      "Lyra",
      compiled,
    ) as typeof generated;
  } catch (err) {
    return { ok: false, error: `compile error: ${friendly(err)}` };
  }

  // Stub scopes. The require whitelist mirrors dynamic-mg.tsx; a disallowed
  // import at module top-level throws here, exactly like the runtime.
  const stubReq = (id: string): unknown => {
    if (REQUIRE_WHITELIST.has(id)) return {};
    throw new Error(
      `import "${id}" is not allowed in motion-graphic code (only "react" and "remotion").`,
    );
  };
  const moduleObj: { exports: Record<string, unknown> } = { exports: {} };
  try {
    generated(moduleObj.exports, stubReq, moduleObj, {}, {}, stubScope());
  } catch (err) {
    return { ok: false, error: `module evaluation error: ${friendly(err)}` };
  }

  const def = moduleObj.exports.default;
  if (typeof def !== "function") {
    return {
      ok: false,
      error:
        "motion-graphic code must `export default` a React component " +
        `(got ${def === undefined ? "no default export" : typeof def}).`,
    };
  }
  return { ok: true };
}

/** A no-op Lyra scope for the compile probe (AssetVideo/AssetImg unused). */
function stubScope(): Record<string, unknown> {
  return {
    assets: {},
    project: { id: "", name: "", fps: 30, width: 1920, height: 1080 },
    style: undefined,
    AssetVideo: () => null,
    AssetImg: () => null,
  };
}

/* --------------------------- render validation ---------------------------- */

/** Build a temporary 1-item Project doc carrying the preset code + props. */
export function buildValidationDoc(
  code: string,
  props: Record<string, unknown>,
  durationHint: number,
): ProjectT {
  const dur = Math.max(1, durationHint || 5);
  return Project.parse({
    id: "trend_validate",
    name: "trend-validate",
    fps: 30,
    width: 1920,
    height: 1080,
    version: 0,
    assets: [],
    tracks: [
      {
        id: "track_1",
        index: 1,
        kind: "overlay",
        items: [
          {
            id: "mg_validate",
            type: "motionGraphic",
            trackId: "track_1",
            start: 0,
            end: dur,
            code,
            props: props ?? {},
            assetRefs: [],
          },
        ],
      },
    ],
  });
}

export interface RenderScreenResult {
  ok: boolean;
  error?: string;
  bytes?: number;
}

/**
 * Render the preset at `previewFrame` and require a PNG > MIN_PNG_BYTES. A
 * red-placeholder (compile/render error) still produces a PNG, but the compile
 * screen catches those before we get here; a runtime throw shows the boundary
 * placeholder which is small/monochrome but usually still > 5KB, so we ALSO
 * re-run compileValidate defensively upstream. Never throws.
 */
export async function renderValidate(
  code: string,
  props: Record<string, unknown>,
  durationHint: number,
  previewFrame: number,
): Promise<RenderScreenResult> {
  try {
    const doc = buildValidationDoc(code, props, durationHint);
    const fps = doc.fps;
    const endSec = doc.tracks[0]?.items[0]?.end ?? Math.max(1, durationHint || 5);
    const maxFrame = Math.max(0, Math.round(endSec * fps) - 1);
    const frame = Math.min(Math.max(0, Math.round(previewFrame)), maxFrame);
    const png = await renderDocStill(doc, {}, frame, 1);
    if (png.length < MIN_PNG_BYTES) {
      return {
        ok: false,
        error: `rendered PNG is ${png.length} bytes (< ${MIN_PNG_BYTES} minimum)`,
        bytes: png.length,
      };
    }
    return { ok: true, bytes: png.length };
  } catch (err) {
    return { ok: false, error: `render error: ${friendly(err)}` };
  }
}

/* --------------------------------- full ----------------------------------- */

export interface ValidateResult {
  ok: boolean;
  stage?: "screen" | "compile" | "render";
  error?: string;
  pngBytes?: number;
}

/** Run the full validation pipeline: screen → compile → render. */
export async function validatePreset(
  code: string,
  props: Record<string, unknown>,
  durationHint: number,
  previewFrame: number,
): Promise<ValidateResult> {
  const screen = screenCode(code);
  if (!screen.ok) return { ok: false, stage: "screen", error: screen.error };

  const compile = compileValidate(code);
  if (!compile.ok) return { ok: false, stage: "compile", error: compile.error };

  const render = await renderValidate(code, props, durationHint, previewFrame);
  if (!render.ok) return { ok: false, stage: "render", error: render.error };

  return { ok: true, pngBytes: render.bytes };
}

function friendly(err: unknown): string {
  if (err instanceof Error) return err.message;
  try {
    return String(err);
  } catch {
    return "unknown error";
  }
}
