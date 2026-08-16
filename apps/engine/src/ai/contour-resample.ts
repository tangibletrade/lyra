/**
 * Fixed-length, correspondence-preserving resampling of a closed contour.
 *
 * Douglas-Peucker (`mask-contour.ts#simplifyClosedLoop`) returns a DIFFERENT
 * number of points per frame with no cross-frame vertex identity — contour A
 * (88 points) cannot be lerped pairwise against contour B (73 points). This
 * module solves that by resampling every contour to a fixed point count N by
 * arc length, anchored at a consistent geometric feature and traversed in a
 * canonical winding direction, BEFORE it is ever stored. Index i then means
 * "the same fraction of the way around the silhouette, starting from the top,
 * traversed in the same direction" on every sample, so
 * `interpolateMaskPoints` (packages/timeline/src/animation.ts) can lerp
 * index-for-index.
 *
 * Algorithm:
 *   1. Drop a duplicated closing vertex.
 *   2. Winding normalization via the shoelace signed area: reject a
 *      degenerate (zero-area) sample; reverse if negative. Two contours
 *      traversed in opposite directions would otherwise lerp into a bowtie.
 *   3. Area-weighted centroid (NOT the vertex mean) — RDP leaves vertices
 *      bunched at high-curvature regions, and that bunching changes frame to
 *      frame, so a vertex mean wanders even when the silhouette does not. The
 *      area centroid is a property of the shape, invariant to resampling.
 *   4. Anchor = the outermost crossing of the upward ray (0,-1 in y-down
 *      space) from the centroid with the polygon boundary — deterministic
 *      even when a concave silhouette crosses the ray more than once (picks
 *      the outer boundary). Fallback when no crossing exists (centroid
 *      outside the polygon, e.g. a C-shape): the vertex whose angle from the
 *      centroid is closest to -pi/2, ties broken by greater distance. Always
 *      defined.
 *   5-7. Walk the loop from the anchor in the canonical direction, emit N
 *      points at equal arc-length spacing, round to 4dp (~0.2px at 1920
 *      wide) to keep the doc small.
 *
 * HONEST LIMIT: arc length is not semantic correspondence. If the subject's
 * silhouette changes between samples (e.g. an arm raises), perimeter
 * redistributes and points slide around the boundary — the morph stays
 * continuous and correctly wound, but an intermediate frame can pinch near
 * the new appendage. The mitigation is temporal density (>=2 samples/sec),
 * not a cleverer matcher.
 *
 * The anchor logic also assumes the shape is roughly star-shaped about its
 * centroid (true for a standing/seated person; false for a hoop, or a person
 * mid-cartwheel). When that assumption fails the index origin can jump by a
 * large arc between frames and exactly one interpolated span smears.
 */

export interface ContourPoint {
  x: number;
  y: number;
}

const ROUND_DP = 4;
function round4(v: number): number {
  const f = 10 ** ROUND_DP;
  return Math.round(v * f) / f;
}

/** Signed shoelace area (not doubled). Positive = canonical winding after normalization. */
function signedArea(pts: ContourPoint[]): number {
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

/**
 * Area-weighted centroid of a closed polygon (step 3). Falls back to the
 * vertex mean only for a near-zero-area polygon, which callers should
 * already have rejected via `resampleContour`'s own degenerate check.
 */
export function contourCentroid(pts: ContourPoint[]): ContourPoint {
  const a = signedArea(pts);
  if (Math.abs(a) < 1e-12) {
    let sx = 0;
    let sy = 0;
    for (const p of pts) {
      sx += p.x;
      sy += p.y;
    }
    return { x: sx / pts.length, y: sy / pts.length };
  }
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const q = pts[(i + 1) % pts.length]!;
    const cross = p.x * q.y - q.x * p.y;
    cx += (p.x + q.x) * cross;
    cy += (p.y + q.y) * cross;
  }
  return { x: cx / (6 * a), y: cy / (6 * a) };
}

/** A boundary position expressed as an edge index plus a fraction along it (0 = the start vertex). */
interface Anchor {
  edgeIndex: number;
  t: number;
}

/** Step 4: outermost upward-ray crossing, with the nearest-by-angle-vertex fallback. */
function findAnchor(pts: ContourPoint[], c: ContourPoint): Anchor {
  const n = pts.length;
  let best: Anchor | null = null;
  let bestY = Infinity; // smallest y = farthest along the upward ray from C

  const consider = (edgeIndex: number, t: number, y: number) => {
    if (y < c.y && y < bestY) {
      bestY = y;
      best = { edgeIndex, t };
    }
  };

  for (let i = 0; i < n; i++) {
    const p = pts[i]!;
    const q = pts[(i + 1) % n]!;
    const x0 = p.x - c.x;
    const x1 = q.x - c.x;
    if (x0 === 0 && x1 === 0) {
      consider(i, 0, p.y);
      consider(i, 1, q.y);
      continue;
    }
    if (x0 === 0) {
      consider(i, 0, p.y);
      continue;
    }
    if (x1 === 0) {
      consider(i, 1, q.y);
      continue;
    }
    if (x0 * x1 > 0) continue; // edge doesn't straddle x = Cx
    const t = x0 / (x0 - x1);
    consider(i, t, p.y + (q.y - p.y) * t);
  }
  if (best) return best;

  // Fallback: centroid is outside the polygon (non-star-shaped silhouette).
  // Nearest-by-angle vertex to "straight up" (-pi/2), ties broken by
  // distance (farther wins).
  const target = -Math.PI / 2;
  let bestIdx = 0;
  let bestScore = Infinity;
  let bestDist = -Infinity;
  for (let i = 0; i < n; i++) {
    const p = pts[i]!;
    const dx = p.x - c.x;
    const dy = p.y - c.y;
    let diff = Math.abs(Math.atan2(dy, dx) - target);
    if (diff > Math.PI) diff = 2 * Math.PI - diff;
    const dist = Math.hypot(dx, dy);
    if (diff < bestScore || (diff === bestScore && dist > bestDist)) {
      bestScore = diff;
      bestDist = dist;
      bestIdx = i;
    }
  }
  return { edgeIndex: bestIdx, t: 0 };
}

/** Point at arc-length `s` (wrapped into [0, perimeter)) along the closed loop. */
function pointAtArcLength(
  pts: ContourPoint[],
  cumLen: number[],
  edgeLen: number[],
  perimeter: number,
  s: number,
): ContourPoint {
  let ss = s % perimeter;
  if (ss < 0) ss += perimeter;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    if (ss <= cumLen[i + 1]! || i === n - 1) {
      const p = pts[i]!;
      const q = pts[(i + 1) % n]!;
      const len = edgeLen[i]!;
      const t = len > 1e-9 ? (ss - cumLen[i]!) / len : 0;
      return { x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t };
    }
  }
  return pts[0]!;
}

/**
 * Resample a closed contour to exactly `pointCount` points, arc-length
 * spaced, canonically wound, anchored at a geometric feature of the shape —
 * so that index i has consistent meaning across independently-produced
 * contours of a moving subject. Returns null for a degenerate input (fewer
 * than 3 usable vertices, or zero/negligible area).
 */
export function resampleContour(
  points: ContourPoint[],
  pointCount = 64,
): ContourPoint[] | null {
  if (points.length < 3) return null;

  // 1. Drop a duplicated closing vertex.
  let pts = points;
  const first = pts[0]!;
  const last = pts[pts.length - 1]!;
  if (pts.length > 3 && first.x === last.x && first.y === last.y) {
    pts = pts.slice(0, -1);
  }
  if (pts.length < 3) return null;

  // 2. Winding normalization.
  const area = signedArea(pts);
  if (area === 0) return null;
  if (area < 0) pts = [...pts].reverse();

  // 3. Area-weighted centroid.
  const centroid = contourCentroid(pts);

  // 4. Anchor.
  const anchor = findAnchor(pts, centroid);

  // Edge lengths + cumulative arc length from vertex 0 (the anchor's offset
  // `sAnchor` is applied when sampling, so the loop needn't be re-rooted).
  const n = pts.length;
  const edgeLen: number[] = new Array(n);
  const cumLen: number[] = new Array(n + 1);
  cumLen[0] = 0;
  for (let i = 0; i < n; i++) {
    const p = pts[i]!;
    const q = pts[(i + 1) % n]!;
    edgeLen[i] = Math.hypot(q.x - p.x, q.y - p.y);
    cumLen[i + 1] = cumLen[i]! + edgeLen[i]!;
  }
  const perimeter = cumLen[n]!;
  if (perimeter < 1e-9) return null;

  const sAnchor = cumLen[anchor.edgeIndex]! + anchor.t * edgeLen[anchor.edgeIndex]!;

  // 5-7. Emit N points at equal arc-length spacing from the anchor, round to 4dp.
  const out: ContourPoint[] = new Array(pointCount);
  for (let k = 0; k < pointCount; k++) {
    const s = sAnchor + (k * perimeter) / pointCount;
    const p = pointAtArcLength(pts, cumLen, edgeLen, perimeter, s);
    out[k] = { x: round4(p.x), y: round4(p.y) };
  }
  return out;
}
