import fs from "fs";
import path from "path";
import { contourField, profileVerts, scoreField, type Shape } from "./envelope";
import { destinationPoint } from "./geo";
import { MODEL_WINDOW_H } from "./openmeteo";
import type { Incident, SpreadEnvelope, SpreadResult, Weather } from "./types";

/**
 * Learned spread envelope (gbdt-conformal-v1). GBDT trained in ml/ predicts growth rate; the 90%
 * envelope at t hours is the footprint grown by a rear-focus ellipse with head distance
 * k90 * rate * t (k90 from split-conformal calibration on held-out fires). Default is a circle:
 * direction wasn't predictable from reanalysis winds and every calibrated ellipse was larger at
 * equal coverage. SPREAD_SHAPE=wind_ellipse switches to the head-rate + Anderson ellipse variant.
 */

type TreeNode =
  | { leaf: number }
  | { f: number; l: number; r: number; m: boolean; t?: number; cats?: number[] };

export interface GbdtModel {
  model: string;
  rate_eps: number;
  features: string[];
  fuel_classes: string[];
  baseline: number;
  trees: { nodes: TreeNode[] }[];
  k: Record<string, number>;
  eval: {
    calibration_fires: number;
    test_fires: number;
    test_coverage90: number;
    test_coverage50?: number;
    holdout_2025_fires: number;
    holdout_2025_coverage90: number;
    holdout_2025_coverage50?: number;
    direction_median_err_deg_downwind: number;
  };
  /** Optional alternative envelope shapes (same features; own rate trees and calibration). */
  shapes?: {
    wind_ellipse?: {
      description: string;
      baseline: number;
      trees: { nodes: TreeNode[] }[];
      k: Record<string, number>;
      lb_max: number;
      midflame_factor: number;
      eval: {
        test_coverage90: number;
        test_coverage50?: number;
        holdout_2025_coverage90: number;
        holdout_2025_coverage50?: number;
        test_area_vs_circle: number;
        holdout_2025_area_vs_circle: number;
      };
    };
    /** 8-sector radius profile by wind tertile (ml/sector.py); uses the circle's radial-rate trees. */
    sector8?: {
      description: string;
      wind_edges_ms: number[];
      by_wind: number[][];
      n_verts: number;
      k: Record<string, number>;
      eval: {
        test_coverage90: number;
        test_coverage50?: number;
        holdout_2025_coverage90: number;
        holdout_2025_coverage50?: number;
        test_area_vs_circle: number;
        holdout_2025_area_vs_circle: number;
        head_to_back: number;
      };
    };
  };
}

/**
 * "circle" is the deployed model. Opt-in alternatives: "wind_ellipse" (~2x the area at equal
 * coverage) and "sector8" (8-sector downwind profile; ~1.01-1.06x the area, so not the default).
 */
export type SpreadShape = "circle" | "wind_ellipse" | "sector8";
export const SPREAD_SHAPES: SpreadShape[] = ["circle", "wind_ellipse", "sector8"];

export function defaultSpreadShape(): SpreadShape {
  const s = process.env.SPREAD_SHAPE as SpreadShape | undefined;
  return s && SPREAD_SHAPES.includes(s) ? s : "circle";
}

/** Wind-tertile index for the sector profile (np.digitize semantics). */
function windBin(edges: number[], windMps: number): number {
  return edges.filter((e) => windMps >= e).length;
}

/** FRP and detection count from ONE satellite pass (the model's *_t0 features are per pass). */
export interface FirmsSummary {
  pointCount: number;
  maxFrp: number;
  totalFrp: number;
  satellite?: string;
  time?: string; // ISO time of the pass
}

export interface LearnedSpreadInput {
  incident: Incident;
  weather: Weather;
  firms?: FirmsSummary | null;
  /** Terrain rise/run along the downwind direction, if known (lib/landfire.ts fetchSlopeAlongWind). */
  slopeAlongWind?: number | null;
  /** Growth rate (km/h) between the last two satellite passes (lib/prev-growth.ts), if known. */
  prevRateKmh?: number | null;
  /** Hours between those two passes, for the explanation. */
  prevDtH?: number | null;
  /** Current VIIRS footprint (lib/prev-growth.ts); envelopes grow from it when present. */
  footprint?: { lat: number; lon: number }[] | null;
  /** Unthinned deduped footprint size; area = count x 0.04 km2 as in training. */
  footprintCount?: number | null;
  horizonHours?: number;
  now?: Date;
  /** Envelope shape; defaults to defaultSpreadShape() (circle unless SPREAD_SHAPE is set). */
  shape?: SpreadShape;
}

const MODEL_PATH = path.join(process.cwd(), "data", "models", "spread_gbdt.json");
let cached: GbdtModel | null | undefined;

/** Load the exported model once; null if the file is missing or unreadable. */
export function loadGbdtModel(): GbdtModel | null {
  if (cached !== undefined) return cached;
  try {
    cached = JSON.parse(fs.readFileSync(MODEL_PATH, "utf8")) as GbdtModel;
  } catch {
    cached = null;
  }
  return cached;
}

/** Raw model output (log-rate) for one feature vector; null entries are missing values. */
export function predictRaw(
  model: { baseline: number; trees: { nodes: TreeNode[] }[] },
  x: (number | null)[]
): number {
  let out = model.baseline;
  for (const tree of model.trees) {
    const nodes = tree.nodes;
    let node = nodes[0];
    while (!("leaf" in node)) {
      const v = x[node.f];
      let goLeft: boolean;
      if (v === null || Number.isNaN(v)) goLeft = node.m;
      else if (node.cats) goLeft = node.cats.includes(Math.round(v));
      else goLeft = v <= (node.t as number);
      node = nodes[goLeft ? node.l : node.r];
    }
    out += node.leaf;
  }
  return out;
}

/** Fuel proxy -> training fuel class (grass / shrub / timber). */
const FUEL_CLASS: Record<Incident["fuelProxy"], string> = {
  grass: "grass",
  brush: "shrub",
  chaparral: "shrub",
  mixed: "timber",
};

/** Saturation vapor-pressure deficit (kPa) from temperature (C) and RH (%). */
function vpdKpa(tempC: number, rhPct: number): number {
  const es = 0.6108 * Math.exp((17.27 * tempC) / (tempC + 237.3));
  return es * (1 - rhPct / 100);
}

/** Weather values the model sees: the forecast window (as in training) or, if absent, current conditions. */
export interface ModelWeather {
  source: "forecast" | "current" | "climatology";
  hours: number | null;
  windMps: number;
  gustMaxMps: number;
  windFromDeg: number;
  tempC: number;
  rhPct: number;
  vpdKpa: number;
}

export function modelWeather(weather: Weather): ModelWeather {
  const w = weather.window;
  if (w) {
    return {
      source: weather.source === "climatology" ? "climatology" : "forecast", hours: w.hours, windMps: w.windSpeedMps, gustMaxMps: w.windGustMaxMps,
      windFromDeg: w.windFromDeg, tempC: w.temperatureC, rhPct: w.humidityPct, vpdKpa: w.vpdKpa,
    };
  }
  return {
    source: "current", hours: null, windMps: weather.windSpeedMps, gustMaxMps: weather.windGustMps,
    windFromDeg: weather.windDirDeg, tempC: weather.temperatureC, rhPct: weather.humidityPct,
    vpdKpa: vpdKpa(weather.temperatureC, weather.humidityPct),
  };
}

function weatherLabel(weather: Weather, mw: ModelWeather): string {
  if (mw.source === "forecast") {
    const by = weather.source === "nws" ? "NWS" : "Open-Meteo";
    return `next ${MODEL_WINDOW_H} h ${by} forecast (${mw.hours} hourly values)`;
  }
  if (mw.source === "current") return "current conditions (forecast unavailable)";
  const b = weather.climatology;
  const where = b?.scope === "nearby" ? `${b.fires} past fires within ${b.radiusKm} km` : `${b?.fires ?? "?"} past California fires`;
  return `LIVE WEATHER UNAVAILABLE, typical weather during ${where} (${b?.months ?? "season"}, ERA5 2018-2024)`;
}

/** Feature vector in the model's order (see ml/common.py FEATURES). */
export function buildFeatures(
  model: GbdtModel,
  input: LearnedSpreadInput
): { x: (number | null)[]; missing: string[] } {
  const { incident, weather, firms } = input;
  const now = input.now ?? new Date();
  const localSolarHour =
    (((now.getUTCHours() + now.getUTCMinutes() / 60 + incident.lon / 15) % 24) + 24) % 24;
  const radiusKm = incident.perimeter.radiusMeters / 1000;
  const mw = modelWeather(weather);
  const footArea =
    input.footprintCount != null && input.footprintCount > 0
      ? Math.log1p(input.footprintCount * (DEDUP_KM * DEDUP_KM))
      : Math.log1p(Math.PI * radiusKm * radiusKm);

  const values: Record<string, number | null> = {
    wind_ms: mw.windMps,
    gust_max_ms: mw.gustMaxMps,
    rh_pct: mw.rhPct,
    temp_c: mw.tempC,
    vpd_kpa: mw.vpdKpa,
    slope_wind: input.slopeAlongWind ?? null,
    hour_sin: Math.sin((2 * Math.PI * localSolarHour) / 24),
    hour_cos: Math.cos((2 * Math.PI * localSolarHour) / 24),
    month: now.getUTCMonth() + 1,
    // Training: deduped 200 m footprint points of the t0 component x 0.04 km2 (ml/build_shape_features.py).
    // Disk area only as a fallback. "log_foot_area" is the older (leaky) name, kept for old model files.
    log_foot_area_t0: footArea,
    log_foot_area: footArea,
    fuel_class: model.fuel_classes.indexOf(FUEL_CLASS[incident.fuelProxy] ?? "timber"),
    log_frp_sum: firms ? Math.log1p(firms.totalFrp) : null,
    frp_max_t0: firms ? firms.maxFrp : null,
    log_n_det: firms ? Math.log1p(firms.pointCount) : null,
    log_prev_rate:
      input.prevRateKmh != null && Number.isFinite(input.prevRateKmh)
        ? Math.log(input.prevRateKmh + model.rate_eps)
        : null,
    night_t0: localSolarHour < 6 || localSolarHour >= 18 ? 1 : 0,
  };
  const x = model.features.map((f) => (f in values ? values[f] : null));
  const missing = model.features.filter((f) => values[f] === null || values[f] === undefined);
  return { x, missing };
}

/** Anderson (1983) length-to-breadth from 10 m wind (m/s); mirrors anderson_lb in ml/common.py. */
export function andersonLb(windMps: number, midflameFactor = 0.4, lbMax = 8): number {
  const u = windMps * 2.237 * midflameFactor; // midflame wind, mph
  const lb = 0.936 * Math.exp(0.2566 * u) + 0.461 * Math.exp(-0.1548 * u) - 0.397;
  return Math.min(Math.max(lb, 1), lbMax);
}

/**
 * Circular footprint (r0Km) grown by a rear-focus ellipse (headKm, lb, major axis toward
 * bearingDeg): the Minkowski sum from ml/ellipse.py, so it matches what was calibrated.
 * lb = 1 gives a circle of radius r0Km + headKm. Returns [lon, lat] rings.
 */
export function envelopePolygon(
  lat: number,
  lon: number,
  r0Km: number,
  headKm: number,
  lb = 1,
  bearingDeg = 0,
  n = 72
): number[][][] {
  const e = Math.sqrt(1 - 1 / (Math.max(lb, 1) ** 2));
  const a = headKm / (1 + e); // semi-major
  const b = a / Math.max(lb, 1); // semi-minor
  const c = a * e; // ellipse center sits c ahead of the rear focus
  const t = (bearingDeg * Math.PI) / 180;
  const u = [Math.sin(t), Math.cos(t)]; // major axis (east, north)
  const v = [u[1], -u[0]];

  const ring: number[][] = [];
  for (let i = 0; i <= n; i++) {
    const phi = (2 * Math.PI * i) / n;
    const nx = Math.sin(phi), ny = Math.cos(phi); // outward normal (east, north)
    const nu = nx * u[0] + ny * u[1];
    const nv = nx * v[0] + ny * v[1];
    const s = Math.sqrt(a * a * nu * nu + b * b * nv * nv) || 1;
    // support point of footprint disk + support point of the ellipse in direction n
    const east = r0Km * nx + c * u[0] + (a * a * nu * u[0] + b * b * nv * v[0]) / s;
    const north = r0Km * ny + c * u[1] + (a * a * nu * u[1] + b * b * nv * v[1]) / s;
    const dist = Math.hypot(east, north);
    const brg = (Math.atan2(east, north) * 180) / Math.PI;
    const [la, lo] = destinationPoint(lat, lon, (brg + 360) % 360, dist);
    ring.push([lo, la]);
  }
  return [ring];
}

const DEDUP_KM = 0.2; // footprint dedup grid (ml/build_dataset.py DEDUP_GRID_M)
/** Coverage levels drawn, low to high; the 90% level is required, others are skipped if not calibrated. */
export const LEVELS = ["0.5", "0.9"] as const;
/**
 * The burned region (concave hull of detections) is drawn with a half-pixel buffer (VIIRS pixels ~375 m+),
 * so isolated detections show as pixel-sized patches. Display only: the union with the calibrated envelope
 * is a superset, so stated coverage still holds.
 */
const PIXEL_RADIUS_KM = 0.25;

const MISSING_LABEL: Record<string, string> = {
  slope_wind: "terrain slope",
  log_prev_rate: "last observed growth",
  log_frp_sum: "FIRMS fire intensity",
  frp_max_t0: "FIRMS fire intensity",
  log_n_det: "FIRMS detections",
};

/** Learned 1..H hour 90% envelopes; null if the model is missing or the prediction non-finite. */
export function computeLearnedEnvelopes(
  input: LearnedSpreadInput,
  model: GbdtModel | null = loadGbdtModel()
): SpreadResult | null {
  if (!model) return null;
  const { incident, weather } = input;
  const horizon = input.horizonHours ?? 3;
  const requested = input.shape ?? defaultSpreadShape();
  const mw = modelWeather(weather);
  const ell = requested === "wind_ellipse" ? model.shapes?.wind_ellipse : undefined;
  // The sector profile needs a real wind direction and a footprint to grow from; otherwise use the circle.
  const sec =
    requested === "sector8" && mw.source !== "climatology" && (input.footprint?.length ?? 0) > 0
      ? model.shapes?.sector8
      : undefined;
  const shape: SpreadShape = ell ? "wind_ellipse" : sec ? "sector8" : "circle"; // fall back if not exported
  const { x, missing } = buildFeatures(model, input);

  // Circle: radial rate trees + k. Ellipse: head-rate trees + its own k, Anderson L:B downwind.
  const rate = Math.max(Math.exp(predictRaw(ell ?? model, x)) - model.rate_eps, 1e-3); // km/h
  const kTable = (ell ?? sec ?? model).k;
  const k90 = kTable["0.9"];
  const levels = LEVELS.filter((a) => Number.isFinite(kTable[a]));
  const lb = ell ? andersonLb(mw.windMps, ell.midflame_factor, ell.lb_max) : 1;
  const bearingDeg = ell || sec ? (mw.windFromDeg + 180) % 360 : 0; // downwind; windFromDeg is "from"
  const secBin = sec ? windBin(sec.wind_edges_ms, mw.windMps) : null;
  const secVerts = sec ? profileVerts(sec.by_wind[secBin!], bearingDeg, sec.n_verts) : null;
  const r0 = incident.perimeter.radiusMeters / 1000;
  if (!Number.isFinite(rate) || !Number.isFinite(k90) || !Number.isFinite(lb)) return null;

  // Growth beyond the footprint: radial (circle) or head distance (ellipse), per level and hour.
  const growthKmByLevel: Record<string, number[]> = {};
  for (const a of levels) growthKmByLevel[a] = Array.from({ length: horizon }, (_, i) => kTable[a] * rate * (i + 1));
  const growthKm = growthKmByLevel["0.9"];

  const footprint = input.footprint && input.footprint.length > 0 ? input.footprint : null;
  const envelopes: SpreadEnvelope[] = [];
  if (footprint) {
    const envShape: Shape = ell
      ? { kind: "ellipse", lb, bearingDeg }
      : secVerts
        ? { kind: "polygon", verts: secVerts }
        : { kind: "circle" };
    const field = scoreField(footprint, envShape, Math.max(growthKm[horizon - 1], PIXEL_RADIUS_KM));
    const near = ell || secVerts ? scoreField(footprint, { kind: "circle" }, PIXEL_RADIUS_KM, { grid: field }) : field;
    for (let t = 1; t <= horizon; t++) {
      for (const a of levels) {
        const T = growthKmByLevel[a][t - 1];
        // inside iff s <= T (calibrated envelope) or within one pixel of the footprint (burned area)
        const union = field.values.map((v, i) => Math.min(v - T, near.values[i] - PIXEL_RADIUS_KM));
        envelopes.push({ tHours: t, coverage: Number(a), polygon: contourField({ ...field, values: union }, 0) });
      }
    }
  } else {
    for (let t = 1; t <= horizon; t++) {
      for (const a of levels) {
        envelopes.push({
          tHours: t,
          coverage: Number(a),
          polygon: {
            type: "Polygon",
            coordinates: envelopePolygon(incident.lat, incident.lon, r0, growthKmByLevel[a][t - 1], lb, bearingDeg),
          },
        });
      }
    }
  }

  const ev = model.eval;
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const missingNames = [...new Set(missing.map((f) => MISSING_LABEL[f] ?? f))];
  const hours = growthKm.map((_, i) => `${i + 1}h`).join(" / ");
  const grows = (a: string) => growthKmByLevel[a].map((g) => `+${g.toFixed(2)}`).join(" / ");
  const levelPct = (a: string) => `${Math.round(Number(a) * 100)}%`;
  const growthLine = levels.map((a) => `${levelPct(a)} ${grows(a)} km`).join(", ");
  const cov = (c90: number, c50: number | undefined) =>
    (c50 != null && levels.includes("0.5") ? `50% → ${pct(c50)} / ` : "") + `90% → ${pct(c90)}`;
  const notes = [
    ell
      ? `Learned head rate: ${rate.toFixed(2)} km/h (gradient-boosted trees on VIIRS satellite growth)`
      : `Learned growth rate: ${rate.toFixed(2)} km/h (gradient-boosted trees on VIIRS satellite growth)`,
    `Envelope ${ell ? "head " : ""}growth at ${hours}${ell ? " (downwind)" : ""}: ${growthLine} (k90 = ${k90.toFixed(2)})`,
    ell
      ? `Held-out coverage: ${cov(ell.eval.test_coverage90, ell.eval.test_coverage50)} on ${ev.test_fires} test fires; ${cov(ell.eval.holdout_2025_coverage90, ell.eval.holdout_2025_coverage50)} on ${ev.holdout_2025_fires} fires from 2025`
      : sec
        ? `Held-out coverage: ${cov(sec.eval.test_coverage90, sec.eval.test_coverage50)} on ${ev.test_fires} test fires; ${cov(sec.eval.holdout_2025_coverage90, sec.eval.holdout_2025_coverage50)} on ${ev.holdout_2025_fires} fires from 2025`
        : `Held-out coverage: ${cov(ev.test_coverage90, ev.test_coverage50)} on ${ev.test_fires} test fires; ${cov(ev.holdout_2025_coverage90, ev.holdout_2025_coverage50)} on ${ev.holdout_2025_fires} fires from 2025`,
    footprint
      ? `Grown from the current VIIRS footprint (${input.footprintCount ?? footprint.length} points, last 5 days)`
      : "Footprint unavailable: grown from a disk around the incident",
    `Inputs: ${weatherLabel(weather, mw)}: wind ${mw.windMps.toFixed(1)} m/s, gusts to ${mw.gustMaxMps.toFixed(1)} m/s, RH ${Math.round(mw.rhPct)}%, ${FUEL_CLASS[incident.fuelProxy]} fuel (${incident.fuelSource === "LANDFIRE" ? "LANDFIRE" : "estimated from location"})` +
      (input.firms
        ? `, FRP ${Math.round(input.firms.totalFrp)} MW from ${input.firms.pointCount} detections in the latest pass` +
          (input.firms.satellite && input.firms.time
            ? ` (${input.firms.satellite}, ${new Date(input.firms.time).toISOString().slice(11, 16)} UTC)`
            : "")
        : "") +
      (input.prevRateKmh != null
        ? `, last observed growth ${input.prevRateKmh.toFixed(2)} km/h` +
          (input.prevDtH != null ? ` over the previous ${input.prevDtH.toFixed(1)} h between passes` : "")
        : "") +
      (input.slopeAlongWind != null ? `, downwind slope ${(input.slopeAlongWind * 100).toFixed(0)}%` : ""),
    ...(missingNames.length ? [`Not available (model uses typical values): ${missingNames.join(", ")}`] : []),
    ell
      ? `Wind-driven ellipse: L:B ${lb.toFixed(2)} toward ${Math.round(bearingDeg)}° (Anderson shape); about ${ell.eval.test_area_vs_circle.toFixed(1)}× the circle's area at equal coverage, and spread direction was ${Math.round(ev.direction_median_err_deg_downwind)}° off downwind (median)`
      : sec
        ? `8-sector profile leaning downwind toward ${Math.round(bearingDeg)}° (wind bin ${secBin! + 1} of 3; past fires reached ~${sec.eval.head_to_back.toFixed(1)}× farther downwind than upwind on average); about ${sec.eval.test_area_vs_circle.toFixed(2)}× the circle's area at equal coverage on test fires, ${sec.eval.holdout_2025_area_vs_circle.toFixed(2)}× on 2025 fires`
        : `Circular envelope: spread direction was not predictable from weather data (median ${Math.round(ev.direction_median_err_deg_downwind)}° off downwind)`,
    "Calibrated on ~12 h satellite pass pairs; 1-3 h radii are linear extrapolation",
  ];

  return {
    envelopes,
    explain: { model: model.model, shape, lengthToBreadth: lb, bearingDeg: ell || sec ? bearingDeg : null, rateKmH: rate,
      growthKm,
      growthKmByLevel,
      footprintSource: footprint ? "viirs" : "disk",
      footprintPoints: footprint ? (input.footprintCount ?? footprint.length) : null,
      drivers: {
        windMps: mw.windMps,
        gustMaxMps: mw.gustMaxMps,
        rhPct: mw.rhPct,
        fuel: FUEL_CLASS[incident.fuelProxy],
        weatherBasis: weather.source === "climatology" ? "climatology" : mw.source,
        forecastHours: mw.hours,
      },
      missingInputs: missingNames,
      notes,
    },
  };
}
