/**
 * Live `log_prev_rate` feature: the growth rate between the last two satellite passes, computed
 * exactly as ml/build_dataset.py labels a pass pair (stage_pairs + label_component + ellipse.py),
 * so the value the model sees live matches what it was trained on.
 *
 * Training passes come from VIIRS SNPP + NOAA-20 only; consecutive passes are usually the ~50 min
 * NOAA-20 -> SNPP pair, so most previous rates are 0 (no new pixels). That is expected.
 */
import { fetchFirmsHotspots } from "./firms";
import type { FirmsHotspot } from "./types";

// Mirrors constants in ml/build_dataset.py.
const PASS_GAP_MIN = 20;
const NEW_PIXEL_M = 500;
const DEDUP_GRID_M = 200;
const FOOT_RADIUS_M = 10_000;
const MAX_FOOT = 800;
const MAX_NEW = 600;
const MAX_DT_H = 26;
const MIN_NEW_FOR_SHAPE = 5;
const LINK_M = 1500;
const PREV_MATCH_M = 5000;

// Mirrors ml/ellipse.py.
const LB_GRID = [1.0, 1.25, 1.5, 2.0, 2.5, 3.0, 4.0, 5.0, 6.0, 8.0];
const THETA_GRID_DEG = Array.from({ length: 36 }, (_, i) => i * 10);

/** FIRMS NRT satellite codes for the two satellites the model was trained on (SNPP, NOAA-20). */
export const TRAINING_SATELLITES = new Set(["N", "N20"]);

/**
 * EPSG:3310 (NAD83 / California Albers), the projection training used: distances and the 200 m
 * dedup grid line up exactly, which matters at the 500 m "new pixel" threshold. Snyder (1987) 14-3..14-7.
 */
const ALB = (() => {
  const a = 6378137, f = 1 / 298.257222101, e2 = f * (2 - f), e = Math.sqrt(e2);
  const rad = Math.PI / 180;
  const m = (p: number) => Math.cos(p) / Math.sqrt(1 - e2 * Math.sin(p) ** 2);
  const q = (p: number) => {
    const s = Math.sin(p);
    return (1 - e2) * (s / (1 - e2 * s * s) - (1 / (2 * e)) * Math.log((1 - e * s) / (1 + e * s)));
  };
  const p1 = 34 * rad, p2 = 40.5 * rad;
  const n = (m(p1) ** 2 - m(p2) ** 2) / (q(p2) - q(p1));
  const C = m(p1) ** 2 + n * q(p1);
  const rho0 = (a * Math.sqrt(C - n * q(0))) / n;
  return { a, n, C, rho0, q, rad, lon0: -120 * rad, y0: -4_000_000 };
})();

export function toEpsg3310(lat: number, lon: number): [number, number] {
  const { a, n, C, rho0, q, rad, lon0, y0 } = ALB;
  const rho = (a * Math.sqrt(C - n * q(lat * rad))) / n;
  const th = n * (lon * rad - lon0);
  return [rho * Math.sin(th), rho0 - rho * Math.cos(th) + y0];
}

type XY = [number, number];

export interface PrevGrowth {
  /** Growth rate (km/h) of the previous pass pair; null where training would have NaN. */
  prevRateKmh: number | null;
  /** Hours between the two passes used, if any. */
  prevDtH: number | null;
  /** Active front (mean of latest-pass detections in the main component); training's `front`. */
  front: { lat: number; lon: number } | null;
  latestPassTime: string | null;
  /**
   * Current footprint of the main component: 200 m-deduped detections from every pass in the
   * window, thinned to <= MAX_FOOTPRINT points for drawing envelopes. Null if no detections.
   */
  footprint: { lat: number; lon: number }[] | null;
  /** Unthinned deduped footprint size; footprint area = count x 0.04 km2, as training's foot_area_km2. */
  footprintCount: number | null;
}

const MAX_FOOTPRINT = 800;

interface Det {
  lat: number;
  lon: number;
  x: number;
  y: number;
  t: number; // ms
  sat: string;
  pixM: number; // pixel size, m
}

interface Pass {
  dets: Det[];
  t: number; // median time, ms
}

// ---------------------------------------------------------------- small geometry helpers

/** Uniform-grid spatial index over points for fixed-radius queries. */
class Grid {
  private cells = new Map<string, number[]>();
  constructor(private pts: XY[], private cell: number) {
    pts.forEach((p, i) => {
      const k = this.key(Math.floor(p[0] / cell), Math.floor(p[1] / cell));
      const c = this.cells.get(k);
      if (c) c.push(i);
      else this.cells.set(k, [i]);
    });
  }
  private key(cx: number, cy: number) {
    return `${cx},${cy}`;
  }
  /** Indices of points within r (inclusive) of (x, y). */
  within(x: number, y: number, r: number): number[] {
    const out: number[] = [];
    const n = Math.ceil(r / this.cell);
    const cx = Math.floor(x / this.cell), cy = Math.floor(y / this.cell);
    for (let i = cx - n; i <= cx + n; i++) {
      for (let j = cy - n; j <= cy + n; j++) {
        for (const k of this.cells.get(this.key(i, j)) ?? []) {
          const p = this.pts[k];
          if (Math.hypot(p[0] - x, p[1] - y) <= r) out.push(k);
        }
      }
    }
    return out;
  }
  /** Distance to the nearest point, searching rings out to maxR; Infinity if none within maxR. */
  nearest(x: number, y: number, maxR: number): { d: number; i: number } {
    let best = { d: Infinity, i: -1 };
    for (const k of this.within(x, y, maxR)) {
      const p = this.pts[k];
      const d = Math.hypot(p[0] - x, p[1] - y);
      if (d < best.d) best = { d, i: k };
    }
    return best;
  }
}

/** Single-linkage connected-component labels at distance link (scipy query_pairs + connected_components). */
function components(pts: XY[], link: number): number[] {
  const parent = pts.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  const grid = new Grid(pts, link);
  pts.forEach((p, i) => {
    for (const j of grid.within(p[0], p[1], link)) {
      const a = find(i), b = find(j);
      if (a !== b) parent[a] = b;
    }
  });
  return pts.map((_, i) => find(i));
}

/** np.unique(np.round(xy / 200) * 200, axis=0). */
function dedup(pts: XY[]): XY[] {
  const seen = new Map<string, XY>();
  for (const [x, y] of pts) {
    const p: XY = [Math.round(x / DEDUP_GRID_M) * DEDUP_GRID_M, Math.round(y / DEDUP_GRID_M) * DEDUP_GRID_M];
    seen.set(`${p[0]},${p[1]}`, p);
  }
  return [...seen.values()];
}

/** Deterministic subsample to n points (training uses a seeded random choice). */
function thin(pts: XY[], n: number): XY[] {
  if (pts.length <= n) return pts;
  return Array.from({ length: n }, (_, i) => pts[Math.floor((i * pts.length) / n)]);
}

function thinIdx(idx: number[], n: number): number[] {
  if (idx.length <= n) return idx;
  return Array.from({ length: n }, (_, i) => idx[Math.floor((i * idx.length) / n)]);
}

/** np.quantile with linear interpolation. */
function quantile(values: number[], q: number): number {
  const s = [...values].sort((a, b) => a - b);
  const pos = q * (s.length - 1);
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

/** Convex-hull edge lengths and outward unit normals (ellipse.hull_edges); empty if degenerate. */
export function hullEdges(pts: XY[]): { len: number[]; normal: XY[] } {
  const empty = { len: [], normal: [] };
  if (pts.length < 3) return empty;
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: XY, a: XY, b: XY) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: XY[] = [], upper: XY[] = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
    lower.push(q);
  }
  for (const q of [...p].reverse()) {
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
    upper.push(q);
  }
  const v = lower.slice(0, -1).concat(upper.slice(0, -1)); // counter-clockwise
  if (v.length < 3) return empty; // collinear (scipy raises QhullError)
  const len: number[] = [], normal: XY[] = [];
  v.forEach((a, i) => {
    const b = v[(i + 1) % v.length];
    const ex = b[0] - a[0], ey = b[1] - a[1];
    const l = Math.hypot(ex, ey);
    len.push(l);
    normal.push([ey / Math.max(l, 1e-12), -ex / Math.max(l, 1e-12)]);
  });
  return { len, normal };
}

function ecc(lb: number): number {
  const l = Math.max(lb, 1);
  return Math.sqrt(1 - 1 / (l * l));
}

/** ellipse.envelope_growth_area (Steiner formula). */
export function envelopeGrowthArea(
  head: number, lb: number, thetaDeg: number, edges: { len: number[]; normal: XY[] }
): number {
  const e = ecc(lb);
  const a = head / (1 + e), b = a / lb;
  const t = (thetaDeg * Math.PI) / 180;
  const u: XY = [Math.sin(t), Math.cos(t)], v: XY = [u[1], -u[0]];
  let s = 0;
  edges.len.forEach((L, i) => {
    const n = edges.normal[i];
    const nu = n[0] * u[0] + n[1] * u[1], nv = n[0] * v[0] + n[1] * v[1];
    s += L * Math.sqrt(a * a * nu * nu + b * b * nv * nv);
  });
  return s + Math.PI * a * b;
}

/** ellipse.fit_tightest_ellipse: grid search (theta, L:B, head) covering 90% of new pixels with least area. */
export function fitTightestEllipse(newXy: XY[], footXy: XY[], hullXy: XY[], q = 0.9) {
  const edges = hullEdges(hullXy);
  const N = newXy.length, F = footXy.length;
  const dx = new Float64Array(N * F), dy = new Float64Array(N * F), r = new Float64Array(N * F);
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < F; j++) {
      const k = i * F + j;
      dx[k] = newXy[i][0] - footXy[j][0];
      dy[k] = newXy[i][1] - footXy[j][1];
      r[k] = Math.hypot(dx[k], dy[k]);
    }
  }
  const proj = new Float64Array(N * F);
  const mins = new Array<number>(N);
  let best = { theta: NaN, lb: NaN, head: NaN, area: Infinity };
  for (const theta of THETA_GRID_DEG) {
    const t = (theta * Math.PI) / 180, ux = Math.sin(t), uy = Math.cos(t);
    for (let k = 0; k < N * F; k++) proj[k] = dx[k] * ux + dy[k] * uy;
    for (const lb of LB_GRID) {
      const e = ecc(lb);
      for (let i = 0; i < N; i++) {
        let m = Infinity;
        for (let j = 0, k = i * F; j < F; j++, k++) {
          const s = r[k] - e * proj[k];
          if (s < m) m = s;
        }
        mins[i] = m / (1 - e);
      }
      const head = quantile(mins, q);
      const area = envelopeGrowthArea(head, lb, theta, edges);
      if (area < best.area) best = { theta, lb, head, area };
    }
  }
  return best;
}

/** build_dataset.label_component, returning only the head distance (meters). */
function headDistanceM(F: XY[], N: XY[]): number {
  if (N.length === 0) return 0;
  const newGrid = new Grid(N, FOOT_RADIUS_M);
  let near = F.filter((f) => newGrid.nearest(f[0], f[1], FOOT_RADIUS_M).d < Infinity);
  if (near.length === 0) near = F;
  const nearT = thin(near, MAX_FOOT), newT = thin(N, MAX_NEW);
  const km = (p: XY[]) => p.map(([x, y]) => [x / 1000, y / 1000] as XY);
  if (N.length >= MIN_NEW_FOR_SHAPE) {
    return fitTightestEllipse(km(newT), km(nearT), km(F)).head * 1000;
  }
  const dists = newT.map((n) => Math.min(...nearT.map((f) => Math.hypot(n[0] - f[0], n[1] - f[1]))));
  return quantile(dists, 0.9);
}

// ---------------------------------------------------------------- FIRMS -> passes

function hotspotTime(hs: FirmsHotspot): number {
  const t = hs.acq_time.padStart(4, "0");
  return Date.parse(`${hs.acq_date}T${t.slice(0, 2)}:${t.slice(2, 4)}:00Z`);
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** build_dataset.split_passes: new pass when the satellite changes or the gap exceeds 20 min. */
function splitPasses(dets: Det[]): Pass[] {
  const sorted = [...dets].sort((a, b) => a.t - b.t);
  const passes: Pass[] = [];
  let cur: Det[] = [];
  sorted.forEach((d, i) => {
    const prev = sorted[i - 1];
    if (prev && (d.sat !== prev.sat || d.t - prev.t > PASS_GAP_MIN * 60_000)) {
      passes.push({ dets: cur, t: median(cur.map((c) => c.t)) });
      cur = [];
    }
    cur.push(d);
  });
  if (cur.length) passes.push({ dets: cur, t: median(cur.map((c) => c.t)) });
  return passes;
}

const mean = (pts: XY[]): XY => [
  pts.reduce((s, p) => s + p[0], 0) / pts.length,
  pts.reduce((s, p) => s + p[1], 0) / pts.length,
];

/**
 * Previous-pair growth rate for the fire at (lat, lon).
 *
 * `hotspots` should cover a few days around the fire. Detections are restricted to the training
 * satellites and nominal/high confidence, then to the single-linkage (1.5 km) components that come
 * within `radiusMeters` of the incident (training assigned detections by perimeter instead).
 */
export function computePrevGrowth(
  hotspots: FirmsHotspot[],
  incident: { lat: number; lon: number; radiusMeters: number }
): PrevGrowth {
  const none: PrevGrowth = {
    prevRateKmh: null, prevDtH: null, front: null, latestPassTime: null, footprint: null, footprintCount: null,
  };
  const [ix, iy] = toEpsg3310(incident.lat, incident.lon);

  let dets: Det[] = hotspots
    .filter((h) => TRAINING_SATELLITES.has(h.satellite) && h.confidence.toLowerCase() !== "l")
    .map((h) => {
      const [x, y] = toEpsg3310(h.latitude, h.longitude);
      return { lat: h.latitude, lon: h.longitude, x, y,
      t: hotspotTime(h),
      sat: h.satellite,
      pixM: 1000 * Math.max(h.scan || 0, h.track || 0) };
    })
    .filter((d) => Number.isFinite(d.t));
  if (dets.length === 0) return none;

  // Keep the fire's own detections: components that reach the incident.
  const lab = components(dets.map((d) => [d.x, d.y]), LINK_M);
  const reach = Math.max(incident.radiusMeters, LINK_M);
  const keep = new Set<number>();
  dets.forEach((d, i) => {
    if (Math.hypot(d.x - ix, d.y - iy) <= reach) keep.add(lab[i]);
  });
  dets = dets.filter((_, i) => keep.has(lab[i]));
  if (dets.length === 0) return none;

  const passes = splitPasses(dets);
  const pn = passes[passes.length - 1];
  const xy = (ds: Det[]) => ds.map((d) => [d.x, d.y] as XY);

  // Current front: mean of latest-pass detections in the component holding most of them.
  const allDets = passes.flatMap((p) => p.dets);
  const footNow = dedup(xy(allDets));
  // Lat/lon of each deduped point: dedup keeps first-occurrence order, so walk the same detections.
  const footLatLon: { lat: number; lon: number }[] = [];
  const seenKeys = new Set<string>();
  for (const d of allDets) {
    const k = `${Math.round(d.x / DEDUP_GRID_M) * DEDUP_GRID_M},${Math.round(d.y / DEDUP_GRID_M) * DEDUP_GRID_M}`;
    if (!seenKeys.has(k)) {
      seenKeys.add(k);
      footLatLon.push({ lat: d.lat, lon: d.lon });
    }
  }
  const nowLab = components(footNow, LINK_M);
  const nowGrid = new Grid(footNow, DEDUP_GRID_M);
  const pnLab = pn.dets.map((d) => nowLab[nowGrid.nearest(d.x, d.y, DEDUP_GRID_M).i]);
  const counts = new Map<number, number>();
  pnLab.forEach((l) => counts.set(l, (counts.get(l) ?? 0) + 1));
  const main = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const frontDets = pn.dets.filter((_, i) => pnLab[i] === main);
  const front = mean(xy(frontDets));
  const [frontLat, frontLon] = mean(frontDets.map((d) => [d.lat, d.lon] as XY));
  const mainIdx = footNow.map((_, i) => i).filter((i) => nowLab[i] === main);
  const result: PrevGrowth = {
    prevRateKmh: null,
    prevDtH: null,
    front: { lat: frontLat, lon: frontLon },
    latestPassTime: new Date(pn.t).toISOString(),
    footprint: thinIdx(mainIdx, MAX_FOOTPRINT).map((i) => footLatLon[i]),
    footprintCount: mainIdx.length,
  };
  if (passes.length < 2) return result; // first pass of the fire: no previous pair

  // Previous pair (p_{n-1} -> p_n), labeled as in build_dataset.stage_pairs.
  const p0 = passes[passes.length - 2];
  const dtH = (pn.t - p0.t) / 3_600_000;
  if (dtH > MAX_DT_H || dtH <= 0) return result;

  const foot = dedup(xy(passes.slice(0, -1).flatMap((p) => p.dets)));
  const footGrid = new Grid(foot, 1000);
  const newPts = dedup(
    pn.dets
      .filter((d) => {
        const thr = Math.max(NEW_PIXEL_M, d.pixM);
        return footGrid.nearest(d.x, d.y, thr).d > thr;
      })
      .map((d) => [d.x, d.y] as XY)
  );
  const all = foot.concat(newPts);
  const labAll = components(all, LINK_M);
  const labF = labAll.slice(0, foot.length), labN = labAll.slice(foot.length);
  const footSnap = new Grid(foot, DEDUP_GRID_M);
  const actLab = p0.dets.map((d) => labF[footSnap.nearest(d.x, d.y, DEDUP_GRID_M).i]);

  // Previous-pair components, matched to the current front within 5 km.
  let bestC = -1, bestD = Infinity;
  for (const c of new Set(actLab)) {
    const f = mean(xy(p0.dets.filter((_, i) => actLab[i] === c)));
    const d = Math.hypot(f[0] - front[0], f[1] - front[1]);
    if (d < bestD) [bestC, bestD] = [c, d];
  }
  if (bestD >= PREV_MATCH_M) return result;

  const F = foot.filter((_, i) => labF[i] === bestC);
  const N = newPts.filter((_, i) => labN[i] === bestC);
  const headM = headDistanceM(F, N);
  return { ...result, prevRateKmh: headM / 1000 / dtH, prevDtH: dtH };
}

const HISTORY_DAYS = 5; // FIRMS area API maximum; training footprints go back to the alarm date
const HISTORY_MARGIN_KM = 20;

/** Fetch recent SNPP + NOAA-20 history around the incident and compute its previous-pair growth. */
export async function fetchPrevGrowth(incident: {
  lat: number;
  lon: number;
  radiusMeters: number;
}): Promise<PrevGrowth | null> {
  const km = incident.radiusMeters / 1000 + HISTORY_MARGIN_KM;
  const dLat = km / 111.32, dLon = dLat / Math.cos((incident.lat * Math.PI) / 180);
  // Snap outward to 0.1 deg so nearby requests share the FIRMS cache entry.
  const fl = (v: number) => (Math.floor(v * 10) / 10).toFixed(1);
  const cl = (v: number) => (Math.ceil(v * 10) / 10).toFixed(1);
  const bbox = [fl(incident.lon - dLon), fl(incident.lat - dLat), cl(incident.lon + dLon), cl(incident.lat + dLat)].join(",");
  try {
    const hotspots = await fetchFirmsHotspots({
      bbox,
      days: HISTORY_DAYS,
      sources: ["VIIRS_SNPP_NRT", "VIIRS_NOAA20_NRT"],
    });
    return computePrevGrowth(hotspots, incident);
  } catch (err) {
    console.warn("[prev-growth] FIRMS history unavailable:", err);
    return null;
  }
}
