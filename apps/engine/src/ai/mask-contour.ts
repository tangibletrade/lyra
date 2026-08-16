/**
 * Probability grid → polygon contour, for turning a SAM2 mask (or any other
 * per-pixel probability map) into a `path` Mask's `points` (see
 * `packages/timeline/src/schema.ts`). Two independent steps:
 *
 *   1. Marching squares over the grid at a threshold, producing closed loops
 *      in grid-pixel coordinates. Ambiguous "saddle" cells (diagonal corners
 *      on the same side of the threshold) are resolved using the actual
 *      corner values, not just their boolean state — see `resolveSaddle`.
 *   2. Douglas–Peucker simplification down to a point budget a `path` mask
 *      can carry without bloating the document, with the epsilon grown
 *      iteratively rather than computed in closed form (the relationship
 *      between epsilon and output point count has no simple inverse).
 *
 * `maskToPolygon` composes both and normalizes to 0..1, matching how
 * `render-item.tsx#maskStyle` already reads `mask.points` — "fractions of the
 * item box" — so a SAM2 result plugs into the existing path-mask renderer
 * with no changes there.
 */

export interface GridPoint {
  x: number;
  y: number;
}

interface Loop {
  points: GridPoint[]; // grid-pixel coords, closed (first !== last, implicitly wraps)
}

/* ------------------------------ marching squares ----------------------------- */

function at(grid: ArrayLike<number>, w: number, x: number, y: number): number {
  return grid[y * w + x] as number;
}

/** Linear-interpolate the crossing fraction of `t` between corner values `v0`,`v1`. */
function crossFrac(t: number, v0: number, v1: number): number {
  const d = v1 - v0;
  if (Math.abs(d) < 1e-9) return 0.5;
  return (t - v0) / d;
}

/**
 * Saddle-cell disambiguation (case where corners a,c are one side of the
 * threshold and b,d the other — all four edges cross). Using the boolean
 * corner states alone is ambiguous between two topologically different
 * pairings; the actual field values break the tie: average the four corners
 * and check which side of the threshold *that* falls on.
 *
 *   sa === centerHigh  → the two "hugged" corners are on the OTHER diagonal
 *   sa !== centerHigh  → the two "hugged" corners are a and c
 *
 * (Derivation: if a,c are high and centre is low, a and c are two separate
 * high blobs meeting only at the corner — hug a,c. If centre is high, a and c
 * are connected THROUGH the middle, so it's b,d that are isolated — hug b,d.
 * The false/false case is the mirror image.)
 */
function useDiagonalAC(sa: boolean, centerHigh: boolean): boolean {
  return sa !== centerHigh;
}

/**
 * Marching squares over a `height x width` row-major grid, at `threshold`.
 * Returns closed loops in grid-pixel coordinates (x in [0,width-1], y in
 * [0,height-1], fractional at crossings). Segments are chained into loops by
 * exact endpoint match, which holds because adjacent cells compute the same
 * shared-edge crossing from the same two corner values.
 */
export function marchingSquares(
  grid: ArrayLike<number>,
  width: number,
  height: number,
  threshold: number,
): Loop[] {
  const segments: [GridPoint, GridPoint][] = [];

  for (let cy = 0; cy < height - 1; cy++) {
    for (let cx = 0; cx < width - 1; cx++) {
      const a = at(grid, width, cx, cy); // top-left
      const b = at(grid, width, cx + 1, cy); // top-right
      const c = at(grid, width, cx + 1, cy + 1); // bottom-right
      const d = at(grid, width, cx, cy + 1); // bottom-left
      const sa = a >= threshold;
      const sb = b >= threshold;
      const sc = c >= threshold;
      const sd = d >= threshold;

      const topCrosses = sa !== sb;
      const rightCrosses = sb !== sc;
      const bottomCrosses = sd !== sc;
      const leftCrosses = sa !== sd;
      const crossCount =
        (topCrosses ? 1 : 0) +
        (rightCrosses ? 1 : 0) +
        (bottomCrosses ? 1 : 0) +
        (leftCrosses ? 1 : 0);
      if (crossCount === 0) continue;

      const pTop: GridPoint = { x: cx + crossFrac(threshold, a, b), y: cy };
      const pRight: GridPoint = { x: cx + 1, y: cy + crossFrac(threshold, b, c) };
      const pBottom: GridPoint = { x: cx + crossFrac(threshold, d, c), y: cy + 1 };
      const pLeft: GridPoint = { x: cx, y: cy + crossFrac(threshold, a, d) };

      if (crossCount === 2) {
        const pts = [
          topCrosses ? pTop : null,
          rightCrosses ? pRight : null,
          bottomCrosses ? pBottom : null,
          leftCrosses ? pLeft : null,
        ].filter((p): p is GridPoint => p !== null);
        segments.push([pts[0]!, pts[1]!]);
      } else if (crossCount === 4) {
        // Saddle: sa === sc, sb === sd (diagonal corners share a state).
        const center = (a + b + c + d) / 4;
        const centerHigh = center >= threshold;
        if (useDiagonalAC(sa, centerHigh)) {
          segments.push([pLeft, pTop]); // hugs a
          segments.push([pRight, pBottom]); // hugs c
        } else {
          segments.push([pTop, pRight]); // hugs b
          segments.push([pLeft, pBottom]); // hugs d
        }
      }
      // crossCount === 1 or 3 cannot occur for a genuine iso-boundary; ignore
      // defensively (would only happen from NaN/inf in the grid).
    }
  }

  return chainSegments(segments);
}

const keyOf = (p: GridPoint): string => `${p.x},${p.y}`;

/** Stitch line segments sharing exact endpoints into closed loops. */
function chainSegments(segments: [GridPoint, GridPoint][]): Loop[] {
  // Adjacency: point key -> up to two {segIdx, otherEnd} entries.
  const adj = new Map<string, { segIdx: number; other: GridPoint }[]>();
  const push = (k: string, entry: { segIdx: number; other: GridPoint }) => {
    const list = adj.get(k);
    if (list) list.push(entry);
    else adj.set(k, [entry]);
  };
  segments.forEach(([p0, p1], i) => {
    push(keyOf(p0), { segIdx: i, other: p1 });
    push(keyOf(p1), { segIdx: i, other: p0 });
  });

  const usedSeg = new Uint8Array(segments.length);
  const loops: Loop[] = [];

  for (let i = 0; i < segments.length; i++) {
    if (usedSeg[i]) continue;
    const [start] = segments[i]!;
    const loop: GridPoint[] = [start];
    usedSeg[i] = 1;
    let next = segments[i]![1];
    // Walk until we return to `start` or run out of unused edges (open chain,
    // e.g. a blob touching the grid boundary — still returned, just unclosed).
    // eslint-disable-next-line no-constant-condition
    while (true) {
      loop.push(next);
      if (keyOf(next) === keyOf(start)) break;
      const candidates = (adj.get(keyOf(next)) ?? []).filter(
        (e) => !usedSeg[e.segIdx],
      );
      if (candidates.length === 0) break; // open chain, stop here
      const chosen = candidates[0]!;
      usedSeg[chosen.segIdx] = 1;
      next = chosen.other;
    }
    if (loop.length >= 3) loops.push({ points: loop });
  }
  return loops;
}

/* ------------------------------ Douglas–Peucker ------------------------------ */

function perpendicularDistance(p: GridPoint, a: GridPoint, b: GridPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-9) return Math.hypot(p.x - a.x, p.y - a.y);
  // |cross product| / |base|
  return Math.abs(dy * p.x - dx * p.y + b.x * a.y - b.y * a.x) / len;
}

/** Classic recursive RDP on an open polyline (`points[0]`..`points[n-1]` fixed). */
function rdp(points: GridPoint[], epsilon: number): GridPoint[] {
  if (points.length < 3) return points;
  const a = points[0]!;
  const b = points[points.length - 1]!;
  let maxDist = -1;
  let maxIdx = -1;
  for (let i = 1; i < points.length - 1; i++) {
    const d = perpendicularDistance(points[i]!, a, b);
    if (d > maxDist) {
      maxDist = d;
      maxIdx = i;
    }
  }
  if (maxDist <= epsilon) return [a, b];
  const left = rdp(points.slice(0, maxIdx + 1), epsilon);
  const right = rdp(points.slice(maxIdx), epsilon);
  return [...left.slice(0, -1), ...right];
}

/**
 * Simplify a CLOSED loop to at most `maxPoints`. Standard RDP needs two fixed
 * endpoints, which a loop doesn't have, so first split it into two open
 * chains at its two most-distant points, RDP each independently, then splice
 * back together — the usual trick for applying RDP to a closed curve.
 */
export function simplifyClosedLoop(
  loop: GridPoint[],
  maxPoints: number,
): GridPoint[] {
  const pts = loop[0] && keyOf(loop[0]) === keyOf(loop[loop.length - 1]!)
    ? loop.slice(0, -1)
    : loop;
  if (pts.length <= 3) return pts;
  if (pts.length <= maxPoints) return pts;

  // Two most-distant points split the loop into two open chains.
  let iA = 0, iB = 1, best = -1;
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      const d = Math.hypot(pts[i]!.x - pts[j]!.x, pts[i]!.y - pts[j]!.y);
      if (d > best) {
        best = d;
        iA = i;
        iB = j;
      }
    }
  }
  const chainA = iA < iB ? pts.slice(iA, iB + 1) : pts.slice(iA).concat(pts.slice(0, iB + 1));
  const chainB = iA < iB
    ? pts.slice(iB).concat(pts.slice(0, iA + 1))
    : pts.slice(iB, iA + 1);

  // Grow epsilon (relative to the loop's own bounding diagonal) until the
  // combined simplified point count is at or under budget. There is no
  // closed-form epsilon → count relationship, so this is a bounded search
  // rather than a single computation.
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const diag = Math.hypot(
    Math.max(...xs) - Math.min(...xs),
    Math.max(...ys) - Math.min(...ys),
  );
  let epsilon = Math.max(diag / 500, 1e-6);
  let result: GridPoint[] = pts;
  for (let iter = 0; iter < 40; iter++) {
    const a = rdp(chainA, epsilon);
    const b = rdp(chainB, epsilon);
    // Each chain includes both its endpoints; drop one copy of the shared
    // endpoints when splicing the two simplified chains back into a loop.
    const merged = [...a.slice(0, -1), ...b.slice(0, -1)];
    if (merged.length <= maxPoints || epsilon > diag) {
      result = merged;
      break;
    }
    result = merged;
    epsilon *= 1.4;
  }
  return result.length >= 3 ? result : pts;
}

/* --------------------------------- area / hit --------------------------------- */

export function polygonArea(points: GridPoint[]): number {
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    const q = points[(i + 1) % points.length]!;
    sum += p.x * q.y - q.x * p.y;
  }
  return Math.abs(sum) / 2;
}

/** Ray-casting point-in-polygon test, grid-pixel coordinates. */
export function pointInPolygon(pt: GridPoint, polygon: GridPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const pi = polygon[i]!;
    const pj = polygon[j]!;
    const intersects =
      pi.y > pt.y !== pj.y > pt.y &&
      pt.x < ((pj.x - pi.x) * (pt.y - pi.y)) / (pj.y - pi.y) + pi.x;
    if (intersects) inside = !inside;
  }
  return inside;
}

/* ---------------------------------- entry point -------------------------------- */

export interface MaskToPolygonOptions {
  /** Probability threshold, 0..1. Default 0.5 (SAM2's own mask convention). */
  threshold?: number;
  /** Max points the output polygon may carry. Default 40. */
  maxPoints?: number;
  /**
   * A seed point (grid-pixel coords) known to be inside the intended subject —
   * typically the prompt point/box centre. When the threshold produces more
   * than one closed loop (a detached limb, noise elsewhere in the frame),
   * prefer whichever loop contains the seed over the largest by area.
   */
  seed?: GridPoint;
}

export interface MaskPolygonResult {
  /** Normalized 0..1 polygon points, matching `Mask.points` in the timeline schema. */
  points: { x: number; y: number }[];
  /** Fraction of the grid's area the chosen loop covers — a rough confidence signal. */
  areaFraction: number;
}

/**
 * Grid (row-major, `height x width`) → simplified polygon, normalized to
 * 0..1 by grid dimensions. Returns null when nothing crosses the threshold
 * (an empty/negative mask is a real result, not an error).
 */
export function maskToPolygon(
  grid: ArrayLike<number>,
  width: number,
  height: number,
  opts: MaskToPolygonOptions = {},
): MaskPolygonResult | null {
  const threshold = opts.threshold ?? 0.5;
  const maxPoints = opts.maxPoints ?? 40;

  const loops = marchingSquares(grid, width, height, threshold);
  if (loops.length === 0) return null;

  let chosen = loops[0]!.points;
  if (opts.seed) {
    const containing = loops.find((l) => pointInPolygon(opts.seed!, l.points));
    chosen = containing
      ? containing.points
      : loops.reduce((a, b) => (polygonArea(b.points) > polygonArea(a.points) ? b : a))
          .points;
  } else if (loops.length > 1) {
    chosen = loops.reduce((a, b) =>
      polygonArea(b.points) > polygonArea(a.points) ? b : a,
    ).points;
  }

  const totalArea = polygonArea(chosen);
  const simplified = simplifyClosedLoop(chosen, maxPoints);

  const normX = width > 1 ? width - 1 : 1;
  const normY = height > 1 ? height - 1 : 1;
  const points = simplified.map((p) => ({
    x: Math.min(1, Math.max(0, p.x / normX)),
    y: Math.min(1, Math.max(0, p.y / normY)),
  }));

  return { points, areaFraction: totalArea / (width * height) };
}
