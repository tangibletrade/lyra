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

export interface AppliedEffects {
  /** Combined CSS filter string (may be empty). */
  filter: string;
  /** Overlay divs to paint above the item content. */
  overlays: OverlaySpec[];
  /** Whether chromatic-aberration wants layered channel clones of content. */
  chromatic?: { offset: number; angle: number };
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
 */
export function applyEffects(effects: readonly Effect[]): AppliedEffects {
  const filters: string[] = [];
  const overlays: OverlaySpec[] = [];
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

  return { filter: filters.join(" ").trim(), overlays, chromatic };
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
