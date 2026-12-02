/**
 * Spread envelopes grown from the real VIIRS footprint, with exactly the membership rule the model
 * was calibrated with (ml/common.py normalized_scores): a point p is inside the level-a, t-hour
 * envelope iff  min_f s(p - f) <= k_a * rate * t,  where s is the envelope shape's distance
 * (Euclidean for a circle, rear-focus ellipse, or a convex polygon's gauge) and f ranges over the
 * footprint REGION: the concave hull (alpha shape) of the detections, as in ml/footprint.py. Points
 * inside the region score 0; outside, f ranges over its boundary (sampled every 100 m) and any
 * isolated detections.
 *
 * The min-score field is computed once on a grid and contoured per (level, hour), so irregular and
 * multi-lobe fires keep their shape and no polygon-union code is needed.
 */
import { contours } from "d3-contour";
import Delaunator from "delaunator";

/** Alpha-shape radius (km) and boundary sampling step; must match ml/footprint.py. */
export const ALPHA_KM = 0.5;
export const EDGE_STEP_KM = 0.1;

type XY = [number, number];

export interface FootprintRegion {
  /** Detections plus boundary edges of the alpha region sampled every EDGE_STEP_KM (km). */
  scorePts: XY[];
  /** Kept Delaunay triangles (circumradius <= alpha); their union is the burned region. */
  tris: [XY, XY, XY][];
}

/** Concave hull (alpha shape) of footprint points in km: ml/footprint.py region_score_points. */
export function footprintRegion(pts: XY[], alpha = ALPHA_KM, step = EDGE_STEP_KM): FootprintRegion {
  if (pts.length < 3 || !(alpha > 0)) return { scorePts: pts, tris: [] };
  const t = Delaunator.from(pts).triangles; // collinear input gives no triangles
  const tris: [XY, XY, XY][] = [];
  const edges = new Map<string, [number, number, number]>(); // key -> [i, j, count]
  for (let k = 0; k < t.length; k += 3) {
    const [a, b, c] = [pts[t[k]], pts[t[k + 1]], pts[t[k + 2]]];
    const la = Math.hypot(b[0] - c[0], b[1] - c[1]), lb = Math.hypot(c[0] - a[0], c[1] - a[1]);
    const lc = Math.hypot(a[0] - b[0], a[1] - b[1]);
    const area2 = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
    const R = (la * lb * lc) / (2 * area2); // circumradius = abc / (4 * area)
    if (!(Number.isFinite(R) && R <= alpha)) continue;
    tris.push([a, b, c]);
    for (const [i, j] of [[t[k], t[k + 1]], [t[k + 1], t[k + 2]], [t[k + 2], t[k]]]) {
      const key = i < j ? `${i},${j}` : `${j},${i}`;
      const e = edges.get(key);
      if (e) e[2]++;
      else edges.set(key, [i, j, 1]);
    }
  }
  const scorePts = [...pts];
  for (const [i, j, n] of edges.values()) {
    if (n !== 1) continue; // interior edge
    const [p, q] = [pts[i], pts[j]];
    const m = Math.max(Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / step), 1);
    for (let s = 1; s < m; s++) scorePts.push([p[0] + ((q[0] - p[0]) * s) / m, p[1] + ((q[1] - p[1]) * s) / m]);
  }
  return { scorePts, tris };
}

export type Shape =
  | { kind: "circle" }
  /** Rear-focus ellipse; head distance along bearingDeg (deg clockwise from north). */
  | { kind: "ellipse"; lb: number; bearingDeg: number }
  /** Convex polygon (east, north) containing the origin; radius 1 = one unit of head distance. */
  | { kind: "polygon"; verts: [number, number][] };

type Scorer = (dx: number, dy: number) => number;

/** Distance-like score of offset (dx, dy) from a footprint point, in the offset's units. */
export function compileShape(shape: Shape): Scorer {
  if (shape.kind === "circle") return (dx, dy) => Math.hypot(dx, dy);
  if (shape.kind === "ellipse") {
    // s = (|d| - e d.u) / (1 - e), from ml/ellipse.py elliptical_scores
    const lb = Math.max(shape.lb, 1);
    const e = Math.sqrt(1 - 1 / (lb * lb));
    const t = (shape.bearingDeg * Math.PI) / 180;
    const ux = Math.sin(t), uy = Math.cos(t);
    return (dx, dy) => (Math.hypot(dx, dy) - e * (dx * ux + dy * uy)) / (1 - e);
  }
  // Gauge (Minkowski functional) of a convex polygon: max_i (n_i . d) / c_i over edges n_i . x <= c_i.
  const v = shape.verts;
  let area2 = 0;
  for (let i = 0; i < v.length; i++) {
    const [x0, y0] = v[i], [x1, y1] = v[(i + 1) % v.length];
    area2 += x0 * y1 - x1 * y0;
  }
  const ccw = area2 > 0;
  const nx: number[] = [], ny: number[] = [];
  for (let i = 0; i < v.length; i++) {
    const [x0, y0] = v[i], [x1, y1] = v[(i + 1) % v.length];
    let ex = y1 - y0, ey = -(x1 - x0); // outward normal for a CCW polygon
    if (!ccw) [ex, ey] = [-ex, -ey];
    const c = ex * x0 + ey * y0;
    if (!(c > 0)) throw new Error("polygon shape must contain the origin");
    nx.push(ex / c);
    ny.push(ey / c);
  }
  return (dx, dy) => {
    let g = 0;
    for (let i = 0; i < nx.length; i++) {
      const s = nx[i] * dx + ny[i] * dy;
      if (s > g) g = s;
    }
    return g;
  };
}

const KM_PER_DEG_LAT = 111.32;

/** Local tangent-plane projection (km) around (lat0, lon0); accurate to <0.5% within ~50 km. */
function projector(lat0: number, lon0: number) {
  const kx = KM_PER_DEG_LAT * Math.cos((lat0 * Math.PI) / 180);
  return {
    fwd: (lat: number, lon: number): [number, number] => [(lon - lon0) * kx, (lat - lat0) * KM_PER_DEG_LAT],
    inv: (x: number, y: number): [number, number] => [lon0 + x / kx, lat0 + y / KM_PER_DEG_LAT], // [lon, lat]
  };
}

export interface ScoreField {
  lat0: number;
  lon0: number;
  x0: number; // km, west edge of cell 0
  y0: number; // km, south edge of row 0
  cellKm: number;
  nx: number;
  ny: number;
  /** Row-major (x fastest), cell centers; min over footprint points of the shape score (km). */
  values: Float64Array;
}

const MAX_CELLS_PER_SIDE = 300;
const MIN_CELL_KM = 0.05;

/**
 * Min-score field over a grid covering the footprint plus `reachKm` (largest threshold to contour).
 * `grid` evaluates another shape on an existing field's grid (same cells, combinable); `alphaKm`
 * sets the concave-hull radius (0 = plain point footprint).
 * Cost is cells x score points (<= 90k x ~1-2k here).
 */
export function scoreField(
  footprint: { lat: number; lon: number }[],
  shape: Shape,
  reachKm: number,
  opts: { grid?: ScoreField; alphaKm?: number } = {}
): ScoreField {
  if (footprint.length === 0) throw new Error("empty footprint");
  const { grid, alphaKm = ALPHA_KM } = opts;
  const lat0 = grid?.lat0 ?? footprint.reduce((s, p) => s + p.lat, 0) / footprint.length;
  const lon0 = grid?.lon0 ?? footprint.reduce((s, p) => s + p.lon, 0) / footprint.length;
  const proj = projector(lat0, lon0);
  const pts = footprint.map((p) => proj.fwd(p.lat, p.lon));
  const region = footprintRegion(pts, alphaKm);
  const score = compileShape(shape);
  if (grid) return fill({ ...grid, values: new Float64Array(grid.nx * grid.ny) }, region, score);

  // Shapes can reach farther than reachKm in some directions (ellipse head, polygon max radius).
  const stretch =
    shape.kind === "ellipse"
      ? 1
      : shape.kind === "polygon"
        ? Math.max(...shape.verts.map(([x, y]) => Math.hypot(x, y)))
        : 1;
  const margin = reachKm * Math.max(stretch, 1) * 1.1 + 0.5;
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const xmin = Math.min(...xs) - margin, xmax = Math.max(...xs) + margin;
  const ymin = Math.min(...ys) - margin, ymax = Math.max(...ys) + margin;
  const cellKm = Math.max(MIN_CELL_KM, Math.max(xmax - xmin, ymax - ymin) / MAX_CELLS_PER_SIDE);
  const nx = Math.ceil((xmax - xmin) / cellKm), ny = Math.ceil((ymax - ymin) / cellKm);
  return fill({ lat0, lon0, x0: xmin, y0: ymin, cellKm, nx, ny, values: new Float64Array(nx * ny) }, region, score);
}

function fill(f: ScoreField, region: FootprintRegion, score: Scorer): ScoreField {
  const { nx, ny, x0, y0, cellKm, values } = f;
  const pts = region.scorePts;
  for (let j = 0; j < ny; j++) {
    const cy = y0 + (j + 0.5) * cellKm;
    for (let i = 0; i < nx; i++) {
      const cx = x0 + (i + 0.5) * cellKm;
      let m = Infinity;
      for (let k = 0; k < pts.length; k++) {
        const s = score(cx - pts[k][0], cy - pts[k][1]);
        if (s < m) m = s;
      }
      values[j * nx + i] = m;
    }
  }
  // Cells inside the burned region score 0 (ml/common.py: new pixels inside the footprint region).
  for (const [a, b, c] of region.tris) {
    const i0 = Math.max(0, Math.floor((Math.min(a[0], b[0], c[0]) - x0) / cellKm));
    const i1 = Math.min(nx - 1, Math.ceil((Math.max(a[0], b[0], c[0]) - x0) / cellKm));
    const j0 = Math.max(0, Math.floor((Math.min(a[1], b[1], c[1]) - y0) / cellKm));
    const j1 = Math.min(ny - 1, Math.ceil((Math.max(a[1], b[1], c[1]) - y0) / cellKm));
    for (let j = j0; j <= j1; j++) {
      const py = y0 + (j + 0.5) * cellKm;
      for (let i = i0; i <= i1; i++) {
        const px = x0 + (i + 0.5) * cellKm;
        if (inTriangle(px, py, a, b, c)) values[j * nx + i] = 0;
      }
    }
  }
  return f;
}

/** Score of one point (km) against a region: 0 inside, else min shape score to its score points. */
export function regionScore(region: FootprintRegion, score: Scorer, x: number, y: number): number {
  if (region.tris.some(([a, b, c]) => inTriangle(x, y, a, b, c))) return 0;
  let m = Infinity;
  for (const [px, py] of region.scorePts) m = Math.min(m, score(x - px, y - py));
  return m;
}

function inTriangle(px: number, py: number, a: XY, b: XY, c: XY): boolean {
  const d1 = (px - b[0]) * (a[1] - b[1]) - (a[0] - b[0]) * (py - b[1]);
  const d2 = (px - c[0]) * (b[1] - c[1]) - (b[0] - c[0]) * (py - c[1]);
  const d3 = (px - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (py - a[1]);
  const neg = d1 < 0 || d2 < 0 || d3 < 0, pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

/** GeoJSON MultiPolygon ([lon, lat]) of the region where the field is <= thresholdKm. */
export function contourField(field: ScoreField, thresholdKm: number): { type: "MultiPolygon"; coordinates: number[][][][] } {
  const { nx, ny, values, cellKm, x0, y0 } = field;
  // d3-contour encloses values >= threshold, so contour the negated field.
  const neg = new Float64Array(values.length);
  for (let i = 0; i < values.length; i++) neg[i] = -values[i];
  const [mp] = contours().size([nx, ny]).thresholds([-thresholdKm])(Array.from(neg));
  const proj = projector(field.lat0, field.lon0);
  // d3-contour grid coordinate g puts sample i at g = i + 0.5, i.e. the cell center.
  const toLonLat = ([gx, gy]: number[]) => proj.inv(x0 + gx * cellKm, y0 + gy * cellKm);
  return {
    type: "MultiPolygon",
    coordinates: mp.coordinates.map((poly) => poly.map((ring) => ring.map(toLonLat))),
  };
}

/** Convex hull (counter-clockwise, Andrew's monotone chain). */
function convexHull(pts: [number, number][]): [number, number][] {
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: number[], a: number[], b: number[]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: [number, number][] = [], upper: [number, number][] = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
    lower.push(q);
  }
  for (const q of [...p].reverse()) {
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
    upper.push(q);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

/**
 * Sector-profile polygon (ml/sector.py profile_verts): radii rho[j] at 360/n-degree sectors clockwise
 * from downwind, linearly interpolated in angle at nVerts points, rotated so sector 0 points toward
 * downwindDeg, convex hull.
 */
export function profileVerts(rho: number[], downwindDeg: number, nVerts = 32): [number, number][] {
  const m = rho.length;
  const pts: [number, number][] = [];
  for (let i = 0; i < nVerts; i++) {
    const phi = (i * 360) / nVerts;
    const pos = phi / (360 / m);
    const j = Math.floor(pos) % m, w = pos - Math.floor(pos);
    const r = (1 - w) * rho[j] + w * rho[(j + 1) % m];
    const t = ((phi + downwindDeg) * Math.PI) / 180;
    pts.push([r * Math.sin(t), r * Math.cos(t)]);
  }
  return convexHull(pts);
}
