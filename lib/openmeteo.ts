import { climatologyWindow } from "./climatology";
import { fetchNwsHourly } from "./nws";
import type { Weather, WeatherWindow } from "./types";

const OPEN_METEO_BASE = "https://api.open-meteo.com/v1/forecast";

/**
 * Forecast window length. Training features were averaged over each satellite pass interval
 * (median 11.5 h); the window spans floor(now) .. ceil(now + 11.5 h), like stage_weather's
 * h.loc[t0.floor("h") : t1.ceil("h")].
 */
export const MODEL_WINDOW_H = 11.5;

const HOURLY_VARS = [
  "wind_speed_10m",
  "wind_gusts_10m",
  "wind_direction_10m",
  "temperature_2m",
  "relative_humidity_2m",
  "vapour_pressure_deficit",
] as const;

export type Hourly = { time: string[] } & Record<(typeof HOURLY_VARS)[number], (number | null)[]>;

/** Aggregate hourly forecast rows in [floor(now), ceil(now + MODEL_WINDOW_H)] as training did. */
export function aggregateWindow(hourly: Hourly, now: Date = new Date()): WeatherWindow | null {
  const HOUR = 3_600_000;
  const start = Math.floor(now.getTime() / HOUR) * HOUR;
  const end = Math.ceil((now.getTime() + MODEL_WINDOW_H * HOUR) / HOUR) * HOUR;

  const rows: Record<(typeof HOURLY_VARS)[number], number>[] = [];
  hourly.time.forEach((iso, i) => {
    const t = Date.parse(iso.endsWith("Z") ? iso : `${iso}Z`); // timezone=GMT gives naive UTC times
    if (!(t >= start && t <= end)) return;
    const row = {} as Record<(typeof HOURLY_VARS)[number], number>;
    for (const v of HOURLY_VARS) {
      const x = hourly[v]?.[i];
      if (x === null || x === undefined || !Number.isFinite(x)) return; // dropna(): skip incomplete hours
      row[v] = x;
    }
    rows.push(row);
  });
  if (rows.length === 0) return null;

  const mean = (f: (r: (typeof rows)[number]) => number) => rows.reduce((s, r) => s + f(r), 0) / rows.length;
  const rad = Math.PI / 180;
  // Vector-average the "from" direction, weighting by speed.
  const u = mean((r) => r.wind_speed_10m * Math.sin(r.wind_direction_10m * rad));
  const v = mean((r) => r.wind_speed_10m * Math.cos(r.wind_direction_10m * rad));
  const speed = mean((r) => r.wind_speed_10m);
  return {
    startISO: new Date(start).toISOString(),
    endISO: new Date(end).toISOString(),
    hours: rows.length,
    windSpeedMps: speed,
    windGustMaxMps: Math.max(...rows.map((r) => r.wind_gusts_10m)),
    windFromDeg: ((Math.atan2(u, v) / rad) % 360 + 360) % 360,
    windSteadiness: Math.hypot(u, v) / Math.max(speed, 1e-6),
    temperatureC: mean((r) => r.temperature_2m),
    humidityPct: mean((r) => r.relative_humidity_2m),
    vpdKpa: mean((r) => r.vapour_pressure_deficit),
  };
}

const TIMEOUT_MS = 5000;
const ATTEMPTS = 2;

/**
 * Current conditions plus the model's forecast window, from the first source that answers:
 * Open-Meteo (retried once), then the NWS gridpoint forecast, then typical fire weather for the
 * place and season (lib/climatology.ts, labeled "climatology"). Null only if all three fail.
 */
export async function fetchWeather(lat: number, lon: number, now: Date = new Date()): Promise<Weather | null> {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      return await fetchOpenMeteo(lat, lon);
    } catch (err) {
      console.warn(`[weather] Open-Meteo attempt ${attempt}/${ATTEMPTS} failed:`, err instanceof Error ? err.message : err);
    }
  }
  try {
    return nwsWeather(await fetchNwsHourly(lat, lon), now);
  } catch (err) {
    console.warn("[weather] NWS gridpoint forecast failed:", err instanceof Error ? err.message : err);
  }
  const clim = climatologyWindow(lat, lon, now);
  if (!clim) return null;
  const w = clim.window;
  console.warn("[weather] using fire-weather climatology:", clim.basis);
  return {
    source: "climatology",
    climatology: clim.basis,
    windSpeedMps: w.windSpeedMps,
    windGustMps: w.windGustMaxMps,
    windDirDeg: w.windFromDeg,
    temperatureC: w.temperatureC,
    humidityPct: w.humidityPct,
    window: w,
  };
}

/** Weather from NWS hourly rows: this hour's forecast for display, the 11.5 h window for the model. */
export function nwsWeather(hourly: Hourly, now: Date = new Date()): Weather {
  const window = aggregateWindow(hourly, now);
  const hourIso = new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000).toISOString().slice(0, 16);
  const i = hourly.time.indexOf(hourIso);
  const at = (k: (typeof HOURLY_VARS)[number]) => (i >= 0 ? hourly[k][i] : null);
  const cur = {
    windSpeedMps: at("wind_speed_10m"), windGustMps: at("wind_gusts_10m"), windDirDeg: at("wind_direction_10m"),
    temperatureC: at("temperature_2m"), humidityPct: at("relative_humidity_2m"),
  };
  if (!window || Object.values(cur).some((v) => v === null || !Number.isFinite(v))) {
    throw new Error("NWS forecast does not cover the next hours");
  }
  return { source: "nws", ...(cur as Record<keyof typeof cur, number>), window };
}

async function fetchOpenMeteo(lat: number, lon: number): Promise<Weather> {
  const params = new URLSearchParams({
    latitude: lat.toString(),
    longitude: lon.toString(),
    current: HOURLY_VARS.filter((v) => v !== "vapour_pressure_deficit").join(","),
    hourly: HOURLY_VARS.join(","),
    forecast_days: "2", // today + tomorrow (GMT) always covers now + 12 h
    timezone: "GMT",
    wind_speed_unit: "ms", // default is km/h; Weather uses m/s
  });

  const url = `${OPEN_METEO_BASE}?${params.toString()}`;

  const res = await fetch(url, { next: { revalidate: 60 }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Open-Meteo API error: ${res.status}`);

  const data = await res.json();
  const current = data.current ?? {};
  const vals = [
    current.wind_speed_10m, current.wind_gusts_10m, current.wind_direction_10m,
    current.temperature_2m, current.relative_humidity_2m,
  ];
  if (!vals.every((x) => typeof x === "number" && Number.isFinite(x))) {
    throw new Error("Open-Meteo response missing current conditions");
  }

  let window: WeatherWindow | null = null;
  try {
    window = data.hourly ? aggregateWindow(data.hourly as Hourly) : null;
  } catch (err) {
    console.warn("Open-Meteo hourly forecast unusable; model will use current conditions:", err);
  }

  return {
    source: "open-meteo",
    windSpeedMps: current.wind_speed_10m,
    windGustMps: current.wind_gusts_10m,
    windDirDeg: current.wind_direction_10m,
    temperatureC: current.temperature_2m,
    humidityPct: current.relative_humidity_2m,
    window,
  };
}
