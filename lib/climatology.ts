/**
 * Offline weather fallback: typical weather while past California fires burned near here at this
 * time of year (data/climatology/fire_weather.json, built by ml/build_weather_climatology.py from
 * the training pairs' ERA5 interval means). Used only when live weather is unavailable, and always
 * labeled as such; it is never shown as current conditions.
 */
import fs from "fs";
import path from "path";
import { distanceKm } from "./geo";
import type { WeatherClimatologyBasis, WeatherWindow } from "./types";

interface Row {
  fire: string;
  lat: number;
  lon: number;
  month: number;
  night: boolean;
  n: number;
  wind: number;
  gust: number;
  temp: number;
  rh: number;
  vpd: number;
  u: number;
  v: number;
}

const FILE = path.join(process.cwd(), "data", "climatology", "fire_weather.json");
const MIN_FIRES = 8;
const LOCAL_KM = 150;
const MAX_LOCAL_FIRES = 20;
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

let cached: Row[] | null | undefined;

function loadRows(): Row[] | null {
  if (cached !== undefined) return cached;
  try {
    cached = (JSON.parse(fs.readFileSync(FILE, "utf8")) as { rows: Row[] }).rows;
  } catch (err) {
    console.error("[climatology] could not load", FILE, err);
    cached = null;
  }
  return cached;
}

/** Circular month distance (Dec-Jan = 1). */
function monthGap(a: number, b: number): number {
  const d = Math.abs(a - b) % 12;
  return Math.min(d, 12 - d);
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Local solar day/night, matching the app's night_t0 definition in lib/spread-gbdt.ts. */
function isNight(lon: number, now: Date): boolean {
  const h = (((now.getUTCHours() + now.getUTCMinutes() / 60 + lon / 15) % 24) + 24) % 24;
  return h < 6 || h >= 18;
}

/**
 * Typical fire weather for (lat, lon) at `now`, widening until at least 8 fires match:
 * fires within 150 km in the same day/night half and +-1 month, then statewide +-1 month,
 * then statewide +-2 months, then statewide any month. Null only if the data file is missing.
 */
export function climatologyWindow(
  lat: number,
  lon: number,
  now: Date = new Date(),
  rows: Row[] | null = loadRows()
): { window: WeatherWindow; basis: WeatherClimatologyBasis } | null {
  if (!rows || rows.length === 0) return null;
  const month = now.getUTCMonth() + 1;
  const night = isNight(lon, now);
  const same = rows.filter((r) => r.night === night);
  const pool = same.length >= MIN_FIRES ? same : rows;

  const withDist = (rs: Row[]) => rs.map((r) => ({ r, km: distanceKm(lat, lon, r.lat, r.lon) }));
  const monthsLabel = (gap: number) =>
    gap >= 6 ? "any month" : Array.from({ length: 2 * gap + 1 }, (_, i) => MONTH_NAMES[(month - 1 - gap + i + 12) % 12]).join("–");

  let picked: Row[] = [];
  let basis: Omit<WeatherClimatologyBasis, "fires"> = { scope: "statewide", months: monthsLabel(6), radiusKm: null };
  const local = withDist(pool.filter((r) => monthGap(r.month, month) <= 1))
    .filter((x) => x.km <= LOCAL_KM)
    .sort((a, b) => a.km - b.km);
  if (local.length >= MIN_FIRES) {
    picked = local.slice(0, MAX_LOCAL_FIRES).map((x) => x.r);
    basis = { scope: "nearby", months: monthsLabel(1), radiusKm: Math.ceil(local[picked.length - 1].km) };
  } else {
    for (const gap of [1, 2, 6]) {
      const cand = pool.filter((r) => monthGap(r.month, month) <= gap);
      if (cand.length >= MIN_FIRES || gap === 6) {
        picked = cand;
        basis = { scope: "statewide", months: monthsLabel(gap), radiusKm: null };
        break;
      }
    }
  }

  const u = picked.reduce((s, r) => s + r.u, 0) / picked.length;
  const v = picked.reduce((s, r) => s + r.v, 0) / picked.length;
  const meanWind = picked.reduce((s, r) => s + r.wind, 0) / picked.length;
  return {
    window: {
      startISO: now.toISOString(),
      endISO: new Date(now.getTime() + 11.5 * 3_600_000).toISOString(),
      hours: 0, // no hourly data: a climatological estimate
      windSpeedMps: median(picked.map((r) => r.wind)),
      windGustMaxMps: median(picked.map((r) => r.gust)),
      windFromDeg: (((Math.atan2(u, v) * 180) / Math.PI) % 360 + 360) % 360,
      windSteadiness: Math.hypot(u, v) / Math.max(meanWind, 1e-6),
      temperatureC: median(picked.map((r) => r.temp)),
      humidityPct: median(picked.map((r) => r.rh)),
      vpdKpa: median(picked.map((r) => r.vpd)),
    },
    basis: { ...basis, fires: new Set(picked.map((r) => r.fire)).size },
  };
}
