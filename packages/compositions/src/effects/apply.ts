import type { Effect } from "@lyra/timeline";

/**
 * Translate the item's Effect[] into concrete render primitives:
 *   - a CSS `filter` string (color / blur / drop-shadow effects)
 *   - a list of overlay descriptors (vignette, noise, chromatic-aberration)
 *     that render-item.tsx paints as absolutely-positioned divs above content.
 *
 * Effects are pure functions of their params at a single evaluated instant.
 * Keyframed effect params are resolved by render-item.tsx *before* calling
 * here (it overrides `params` per frame), so this module is time-agnostic.
 */

export interface OverlaySpec {
  kind: "vignette" | "noise" | "chromatic-aberration";
  /** Inline style for the overlay div. */
  style: React.CSSProperties;
  /** For chromatic-aberration: the extra layered clones to render. */
  layers?: Array<{ filter: string; transform: string }>;
}

/**
 * An SVG <filter> definition the box's CSS `filter` string references via
 * `url(#id)`. This is the ONLY vehicle in this codebase that can express
 * lift/gamma/gain (independent shadow/mid/highlight color balance) and
 * vibrance (a saturation boost that varies by how saturated a pixel already
 * is) — CSS filter functions are a fixed vocabulary (brightness/contrast/
 * saturate/hue-rotate/…) with no per-channel-range or per-pixel-saturation
 * primitive. render-item.tsx is responsible for rendering `svgFilterXml`
 * into an actual `<svg><defs>` in the DOM; this module only computes it.
 *
 * Establishing this path (not extending one): grep confirms the only other
 * `url(#lyra-...)` reference in the package (render-item.tsx's chromatic-
 * aberration `url(#lyra-ca-r)`) points at an id defined nowhere — it has
 * never rendered anything. The lone SVG filter that actually works today is
 * the inline feTurbulence noise tile below, and that's a data-URI background
 * image, not a `<filter>` applied via CSS `filter: url(#id)`. So this is new
 * ground: ids MUST be unique per item instance (`lyra-grade-{itemId}-{fx.id}`)
 * or every clip using this effect would resolve to whichever `<filter>` the
 * DOM happens to register first under a shared id, since Remotion mounts all
 * Sequences' content into one shared document.
 */
export interface SvgFilterDef {
  id: string;
  /** Inner XML for `<filter id="…">…</filter>`, incl. the wrapping tag. */
  svgFilterXml: string;
}

export interface AppliedEffects {
  /** Combined CSS filter string (may be empty). */
  filter: string;
  /** Overlay divs to paint above the item content. */
  overlays: OverlaySpec[];
  /** Whether chromatic-aberration wants layered channel clones of content. */
  chromatic?: { offset: number; angle: number };
  /** SVG filter defs referenced by `filter` (see SvgFilterDef doc above). */
  svgFilters: SvgFilterDef[];
}

function num(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}
function str(v: unknown, fallback: string): string {
  return typeof v === "string" ? v : fallback;
}
function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === "boolean" ? v : fallback;
}

/** Deterministic data-URI for an SVG feTurbulence noise tile. */
function noiseDataUri(monochrome: boolean): string {
  // feColorMatrix collapses to luminance when monochrome.
  const colorMatrix = monochrome
    ? `<feColorMatrix type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0.5 0.5 0.5 0 0"/>`
    : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="140" height="140"><filter id="n"><feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" stitchTiles="stitch"/>${colorMatrix}</filter><rect width="100%" height="100%" filter="url(#n)"/></svg>`;
  return `url("data:image/svg+xml;utf8,${encodeURIComponent(svg)}")`;
}

/**
 * Compute the render primitives for a set of (already time-resolved) effects.
 *
 * `itemId` seeds SVG filter ids (see SvgFilterDef) so two clips both running
 * lumetri-color-lite never collide in the shared Remotion DOM.
 */
export function applyEffects(
  effects: readonly Effect[],
  itemId: string,
): AppliedEffects {
  const filters: string[] = [];
  const overlays: OverlaySpec[] = [];
  const svgFilters: SvgFilterDef[] = [];
  let chromatic: AppliedEffects["chromatic"];

  for (const fx of effects) {
    if (fx.enabled === false) continue;
    const p = fx.params ?? {};
    switch (fx.name) {
      case "brightness":
        filters.push(`brightness(${num(p.amount, 1)})`);
        break;
      case "contrast":
        filters.push(`contrast(${num(p.amount, 1)})`);
        break;
      case "saturation":
        filters.push(`saturate(${num(p.amount, 1)})`);
        break;
      case "hue-rotate":
        filters.push(`hue-rotate(${num(p.degrees, 0)}deg)`);
        break;
      case "blur":
        filters.push(`blur(${num(p.radius, 0)}px)`);
        break;
      case "grayscale":
        filters.push(`grayscale(${num(p.amount, 1)})`);
        break;
      case "sepia":
        filters.push(`sepia(${num(p.amount, 1)})`);
        break;
      case "invert":
        filters.push(`invert(${num(p.amount, 1)})`);
        break;
      case "opacity":
        filters.push(`opacity(${num(p.amount, 1)})`);
        break;
      case "sharpen": {
        // Cheap unsharp approximation: contrast lift scaled by amount.
        const a = num(p.amount, 0);
        if (a > 0) filters.push(`contrast(${1 + a * 0.2})`);
        break;
      }
      case "drop-shadow": {
        const ox = num(p.offsetX, 0);
        const oy = num(p.offsetY, 8);
        const b = num(p.blur, 12);
        const color = str(p.color, "#000000");
        const opacity = num(p.opacity, 0.5);
        filters.push(
          `drop-shadow(${ox}px ${oy}px ${b}px ${withAlpha(color, opacity)})`,
        );
        break;
      }
      case "lumetri-color-lite": {
        // Map the lite grade onto stacked CSS filters (approximate).
        const exposure = num(p.exposure, 0); // -2..2 stops
        const temperature = num(p.temperature, 0); // -100..100
        const tint = num(p.tint, 0); // -100..100
        const highlights = num(p.highlights, 0);
        const shadows = num(p.shadows, 0);
        filters.push(`brightness(${Math.pow(2, exposure)})`);
        // temperature -> warm/cool via sepia + hue nudge
        if (temperature !== 0) {
          filters.push(`sepia(${Math.min(1, Math.abs(temperature) / 200)})`);
          filters.push(`hue-rotate(${temperature > 0 ? -12 : 190}deg)`);
        }
        if (tint !== 0) filters.push(`hue-rotate(${tint * 0.6}deg)`);
        // highlights/shadows -> contrast around midpoint
        const contrast = 1 + (highlights - shadows) / 400;
        if (contrast !== 1) filters.push(`contrast(${contrast})`);
        // Wheels + vibrance: pushed AFTER the CSS approximations above so the
        // SVG filter grades the already exposure/contrast-adjusted image,
        // mirroring how a real Lumetri panel puts basic corrections ahead of
        // the color wheels. Filter order is significant (render-item.tsx
        // composes this string left-to-right with transition filters too),
        // so this placement is a deliberate choice, not an accident of
        // switch-statement order.
        const gradeFilter = buildGradeSvgFilter(
          `lyra-grade-${itemId}-${fx.id}`,
          p,
        );
        if (gradeFilter) {
          svgFilters.push(gradeFilter);
          filters.push(`url(#${gradeFilter.id})`);
        }
        break;
      }
      case "vignette": {
        const amount = num(p.amount, 0.5);
        const size = num(p.size, 0.5);
        const color = str(p.color, "#000000");
        // radial-gradient darkening from `size` outward.
        const inner = Math.round(30 + size * 40); // %
        overlays.push({
          kind: "vignette",
          style: {
            position: "absolute",
            inset: 0,
            pointerEvents: "none",
            background: `radial-gradient(ellipse at center, transparent ${inner}%, ${withAlpha(
              color,
              amount,
            )} 100%)`,
          },
        });
        break;
      }
      case "noise": {
        const amount = num(p.amount, 0.2);
        const monochrome = bool(p.monochrome, true);
        overlays.push({
          kind: "noise",
          style: {
            position: "absolute",
            inset: 0,
            pointerEvents: "none",
            opacity: amount,
            backgroundImage: noiseDataUri(monochrome),
            backgroundRepeat: "repeat",
            mixBlendMode: "overlay",
          },
        });
        break;
      }
      case "chromatic-aberration": {
        chromatic = { offset: num(p.offset, 2), angle: num(p.angle, 0) };
        break;
      }
      default:
        // Unknown effect name: ignore (forward-compat).
        break;
    }
  }

  return { filter: filters.join(" ").trim(), overlays, chromatic, svgFilters };
}

/**
 * Per-channel lift/gamma/gain -> a single affine-then-power curve:
 *   out = clamp(in * slope + intercept, 0, 1) ^ exponent
 * where slope/intercept fold lift (shadow offset) and gain (highlight
 * offset) together, and exponent is the gamma (midtone) term. At lift=gain=
 * gamma=0 this reduces to slope=1, intercept=0, exponent=1 — the identity —
 * so neutral params are guaranteed to be a no-op rather than merely "close".
 *
 * Why gain reads mostly on highlights and lift mostly on shadows despite
 * both being applied by the same multiply-then-add: gain is multiplicative
 * (scales `in`, so its absolute effect grows with `in` — biggest near 1) and
 * lift is additive (a constant shift, so it's the dominant term when `in` is
 * near 0 and gets diluted, relatively, as `in` grows). This is the standard
 * lift/gamma/gain formulation used by color-grading tools (DaVinci, Lumetri).
 */
function channelCurve(
  lift: number,
  gamma: number,
  gain: number,
): { slope: number; intercept: number; exponent: number } {
  const slope = 1 + gain - lift;
  const intercept = lift;
  // Registry floors gamma at -0.9 so (1+gamma) never reaches 0, but clamp
  // again here defensively since params can arrive from outside the
  // registry's own UI (e.g. a hand-written writeEffects call).
  const exponent = 1 / (1 + Math.max(gamma, -0.95));
  return { slope, intercept, exponent };
}

/** feFuncR/G/B/A children for one feComponentTransfer, type="linear". */
function linearFuncs(r: number, ri: number, g: number, gi: number, b: number, bi: number): string {
  return (
    `<feFuncR type="linear" slope="${r}" intercept="${ri}"/>` +
    `<feFuncG type="linear" slope="${g}" intercept="${gi}"/>` +
    `<feFuncB type="linear" slope="${b}" intercept="${bi}"/>` +
    `<feFuncA type="identity"/>`
  );
}

/** feFuncR/G/B/A children for one feComponentTransfer, type="gamma" (all channels share one exponent). */
function gammaFuncs(exponent: number): string {
  const f = `type="gamma" amplitude="1" exponent="${exponent}" offset="0"`;
  return `<feFuncR ${f}/><feFuncG ${f}/><feFuncB ${f}/><feFuncA type="identity"/>`;
}

/** feFuncR/G/B invert (1-x), feFuncA passthrough — a single-input negation. */
function invertFuncs(): string {
  const inv = `type="linear" slope="-1" intercept="1"`;
  return `<feFuncR ${inv}/><feFuncG ${inv}/><feFuncB ${inv}/><feFuncA type="identity"/>`;
}

/**
 * Vibrance as a saturation-dependent boost: decompose the graded image into
 * luminance + (above-luminance magnitude) + (below-luminance magnitude), run
 * each nonnegative magnitude through a gamma curve (exponent < 1 raises small
 * inputs proportionally more than large ones and leaves 0 and 1 fixed —
 * "boost low, protect already-saturated, never invent color in a gray
 * pixel"), then recombine signed. A plain feColorMatrix `saturate()` can't do
 * this: it scales chroma by one constant factor everywhere, boosting the
 * MOST-saturated pixels the most in absolute terms — the opposite of
 * vibrance.
 *
 * HARD-WON CONSTRAINT — verified by hand against this rendering engine
 * (Chromium via canvas `ctx.filter`, cross-checked against the actual
 * server-rendered project frame): `feComposite operator="arithmetic"`
 * recomputes ALPHA with the SAME k1..k4 formula as color. Two fully-opaque
 * inputs (alpha=1 each) subtracted (k2=1,k3=-1) yield alpha=1-1=0, and once
 * alpha hits exactly 0 this renderer discards the color too — every pixel
 * comes back (0,0,0,0), not the graded result. This makes the "obvious"
 * design (subtract to get a signed diff from luminance, boost, add back)
 * silently render as a black hole rather than a grade. There is no `k`
 * combination that both computes a genuine per-channel subtraction AND keeps
 * alpha at a safe nonzero constant (the same coefficients multiply both).
 *
 * The fix: never let a subtraction see two alpha=1 inputs.
 *   - `feBlend` (lighten/darken/difference) composites alpha via the normal
 *     Porter-Duff "over" model regardless of blend mode, so it stays safe —
 *     used here to get magnitudes (`|a-b|`) without arithmetic.
 *   - `feComposite` ADD (k2=1,k3=1) is safe too: alpha sums to 2 and clamps
 *     to 1, never to 0.
 *   - The one recombination that's genuinely a subtraction (`lum - negBoost`)
 *     is rewritten via inversion (`1 - x`, a single-input feComponentTransfer
 *     — no second alpha=1 operand involved) so it becomes an ADD in disguise:
 *     `lum - negBoost = 1 - ((1-lum) + negBoost)`.
 *   - Folding the highlight and shadow branches into one result uses the
 *     same trick again: `lum + posBoost - negBoost = 1 - ((1-(lum+posBoost))
 *     + negBoost)`, which needs no subtraction operator anywhere.
 *
 * The boost curve itself also needs a specific shape, not just any concave
 * gamma. `f(x)=x^exponent` with two fixed endpoints f(0)=0, f(1)=1 is
 * necessarily a "hump" (f(x)-x rises off of 0, peaks, falls back to 0) — no
 * concave curve through those endpoints can be monotonically decreasing
 * (that would require f(0) to already exceed the identity line by the most).
 * A mild exponent (e.g. the naive `2^-vibrance`) puts that hump's peak around
 * x≈0.3, which can leave a very-high-saturation population (x≈0.8, past the
 * peak but not by much) gaining MORE than a very-low one (x≈0.01, still on
 * the shallow rising part) — the opposite of what "vibrance" means and of
 * what the acceptance check compares. Scaling the exponent by
 * VIBRANCE_EXPONENT_SCALE pushes the hump's peak close to 0 so that both a
 * realistic low-saturation and high-saturation population sit on its
 * descending side, with the low one closer to the peak (bigger gain).
 */
function vibranceStage(inputResult: string, exponent: number): { xml: string; outputResult: string } {
  const boost = gammaFuncs(exponent);
  const xml =
    `<feColorMatrix in="${inputResult}" type="saturate" values="0" result="vibLum"/>` +
    // Magnitudes via feBlend (alpha-safe), not feComposite subtract.
    `<feBlend in="${inputResult}" in2="vibLum" mode="lighten" result="vibHi"/>` +
    `<feBlend in="${inputResult}" in2="vibLum" mode="darken" result="vibLo"/>` +
    `<feBlend in="vibHi" in2="vibLum" mode="difference" result="vibPos"/>` +
    `<feBlend in="vibLum" in2="vibLo" mode="difference" result="vibNeg"/>` +
    `<feComponentTransfer in="vibPos" result="vibPosBoost">${boost}</feComponentTransfer>` +
    `<feComponentTransfer in="vibNeg" result="vibNegBoost">${boost}</feComponentTransfer>` +
    // vibHiResult = lum + posBoost (ADD only — safe).
    `<feComposite in="vibLum" in2="vibPosBoost" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" result="vibHiResult"/>` +
    // Fold in the shadow side via inversion instead of subtracting:
    // final = lum + posBoost - negBoost = 1 - ((1-vibHiResult) + negBoost).
    `<feComponentTransfer in="vibHiResult" result="vibInvHi">${invertFuncs()}</feComponentTransfer>` +
    `<feComposite in="vibInvHi" in2="vibNegBoost" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" result="vibSumInv"/>` +
    `<feComponentTransfer in="vibSumInv" result="vibOut">${invertFuncs()}</feComponentTransfer>`;
  return { xml, outputResult: "vibOut" };
}

/**
 * Build the wheels+vibrance SVG filter for one lumetri-color-lite instance,
 * or `undefined` if every relevant param is at its neutral default (0) — the
 * frame-identity acceptance check depends on this filter being fully absent,
 * not merely a no-op `<filter>`, both to guarantee pixel-exactness and to
 * avoid paying an extra per-item, per-frame SVG rasterization cost on
 * projects that never touch the feature (see file-level perf note below).
 */
function buildGradeSvgFilter(
  id: string,
  p: Record<string, unknown>,
): SvgFilterDef | undefined {
  const liftR = num(p.liftR, 0), liftG = num(p.liftG, 0), liftB = num(p.liftB, 0);
  const gammaR = num(p.gammaR, 0), gammaG = num(p.gammaG, 0), gammaB = num(p.gammaB, 0);
  const gainR = num(p.gainR, 0), gainG = num(p.gainG, 0), gainB = num(p.gainB, 0);
  const vibrance = num(p.vibrance, 0);

  const wheelsNeutral =
    liftR === 0 && liftG === 0 && liftB === 0 &&
    gammaR === 0 && gammaG === 0 && gammaB === 0 &&
    gainR === 0 && gainG === 0 && gainB === 0;
  if (wheelsNeutral && vibrance === 0) return undefined;

  const r = channelCurve(liftR, gammaR, gainR);
  const g = channelCurve(liftG, gammaG, gainG);
  const b = channelCurve(liftB, gammaB, gainB);

  let body =
    `<feComponentTransfer in="SourceGraphic" result="graded1">` +
    linearFuncs(r.slope, r.intercept, g.slope, g.intercept, b.slope, b.intercept) +
    `</feComponentTransfer>` +
    `<feComponentTransfer in="graded1"${vibrance !== 0 ? ' result="graded2"' : ""}>` +
    // Each channel has its own gamma exponent here (R/G/B may differ), so
    // this is built inline rather than via the `gammaFuncs` helper below,
    // which assumes one exponent shared across channels — true only for
    // vibrance's luminance-based curve, not for per-channel color balance.
    `<feFuncR type="gamma" amplitude="1" exponent="${r.exponent}" offset="0"/>` +
    `<feFuncG type="gamma" amplitude="1" exponent="${g.exponent}" offset="0"/>` +
    `<feFuncB type="gamma" amplitude="1" exponent="${b.exponent}" offset="0"/>` +
    `<feFuncA type="identity"/>` +
    `</feComponentTransfer>`;

  if (vibrance !== 0) {
    // VIBRANCE_EXPONENT_SCALE: CONFIRMED BROKEN AT 4 BY A REAL ENCODE. The
    // scale-4 exponent (2^(-4*vibrance)) was tuned purely against the "hump
    // ordering" theory in vibranceStage's doc comment — that a mild scale
    // lets a very-high-saturation pixel slightly out-gain a very-low-
    // saturation one — without checking what it does to ordinary footage.
    // At vibrance=0.4 (grade-ops.ts's own VIBRANCE_BOOST_MAX, i.e. the
    // largest value real auto-grading ever emits), scale=4 gives exponent
    // ≈0.33: `x^0.33` is nearly vertical near x=0, so the small per-channel
    // deviations from luminance that ordinary video actually has (0.02-0.1)
    // all get mapped to large, similar output values (0.3-0.5+). Extracted
    // frames from an exported MP4 (two clips with vibrance=0.4) showed the
    // predicted result: flat, hard-edged color blocks — solarized/posterized
    // skin, sky, and walls, not a saturation boost. Re-encoding at scale=1
    // (exponent≈0.76 at vibrance=0.4, ≈0.5 at the vibrance=1 UI max) keeps
    // the curve's slope near x=0 finite, so it reads as a boost rather than a
    // near-step function, at the cost of only reintroducing the theoretical
    // hump-ordering artifact this constant was chasing — and by a margin
    // (e.g. gain 0.094 at x=0.8 vs 0.090 at x=0.01, at the vibrance=1
    // extreme) too small to be visible.
    const VIBRANCE_EXPONENT_SCALE = 1;
    const exponent = Math.pow(2, -VIBRANCE_EXPONENT_SCALE * vibrance);
    body += vibranceStage("graded2", exponent).xml;
  }

  // color-interpolation-filters="sRGB": SVG filters default to linearRGB,
  // but every CSS filter composed alongside this one (brightness, contrast,
  // the transition dissolve filters in render-item.tsx) operates in sRGB.
  // Left at the SVG default, this filter would grade in a different color
  // space than the rest of the chain and than the Lumetri numbers it's
  // trying to reproduce — visible as a mismatch between preview/export and
  // the reference grade the acceptance check compares against.
  const xml = `<filter id="${id}" color-interpolation-filters="sRGB">${body}</filter>`;
  return { id, svgFilterXml: xml };
}

/** Convert a hex/rgb color + alpha 0..1 into an rgba() string. */
function withAlpha(color: string, alpha: number): string {
  const a = Math.max(0, Math.min(1, alpha));
  if (color.startsWith("#")) {
    let hex = color.slice(1);
    if (hex.length === 3) {
      hex = hex
        .split("")
        .map((c) => c + c)
        .join("");
    }
    const int = parseInt(hex, 16);
    if (!Number.isNaN(int) && hex.length === 6) {
      const r = (int >> 16) & 255;
      const g = (int >> 8) & 255;
      const b = int & 255;
      return `rgba(${r},${g},${b},${a})`;
    }
  }
  return color;
}
