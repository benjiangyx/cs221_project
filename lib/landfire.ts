/**
 * Live fuel lookup from LANDFIRE LF2016 FBFM40, the same raster the spread model was
 * trained on (ml/build_dataset.py, stage_landfire). Samples the incident center plus a
 * 1 km ring and takes the majority fuel group.
 */
import type { Incident } from "@/lib/types";
import { TTLCache } from "@/lib/cache";
import { destinationPoint } from "@/lib/geo";

const LF_ELEV_URL =
  "https://lfps.usgs.gov/arcgis/rest/services/Landfire_Topo/LF2020_Elev_CONUS/ImageServer/getSamples";
const LF_FUEL_URL =
  "https://lfps.usgs.gov/arcgis/rest/services/Landfire_LF2016/LF2016_FBFM40_CONUS/ImageServer/getSamples";

type FuelGroup = "grass" | "shrub" | "timber";

/** FBFM40 code ranges, matching FUEL_GROUPS in ml/build_dataset.py (GS 121-124 -> grass). */
function fbfm40Group(code: number): FuelGroup | null {
  if (code >= 101 && code <= 124) return "grass";
  if (code >= 141 && code <= 149) return "shrub";
  if (code >= 161 && code <= 189) return "timber";
  return null; // non-burnable, slash, or no data
}

/** Model fuel group -> Incident.fuelProxy (inverse of FUEL_CLASS in lib/spread-gbdt.ts). */
const GROUP_TO_PROXY: Record<FuelGroup, Incident["fuelProxy"]> = {
  grass: "grass",
  shrub: "brush",
  timber: "mixed",
};

const cache = new TTLCache<Incident["fuelProxy"] | null>(24 * 60 * 60 * 1000);

function samplePoints(lat: number, lon: number): [number, number][] {
  const pts: [number, number][] = [[lon, lat]];
  const dLat = 1 / 111.32; // 1 km
  const dLon = dLat / Math.cos((lat * Math.PI) / 180);
  for (let b = 0; b < 360; b += 45) {
    const r = (b * Math.PI) / 180;
    pts.push([lon + dLon * Math.sin(r), lat + dLat * Math.cos(r)]);
  }
  return pts;
}

/** Majority LANDFIRE fuel at (lat, lon), or null if the service fails or nothing is burnable. */
export async function fetchLandfireFuel(
  lat: number,
  lon: number
): Promise<Incident["fuelProxy"] | null> {
  const key = `${lat.toFixed(3)},${lon.toFixed(3)}`;
  const hit = cache.get(key);
  if (hit !== null) return hit;

  try {
    const body = new URLSearchParams({
      geometry: JSON.stringify({ points: samplePoints(lat, lon), spatialReference: { wkid: 4326 } }),
      geometryType: "esriGeometryMultipoint",
      returnFirstValueOnly: "true",
      f: "json",
    });
    const res = await fetch(LF_FUEL_URL, {
      method: "POST",
      body,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const js = (await res.json()) as { samples?: { value?: string }[] };

    const counts: Record<FuelGroup, number> = { grass: 0, shrub: 0, timber: 0 };
    for (const s of js.samples ?? []) {
      const g = fbfm40Group(Number(s.value));
      if (g) counts[g]++;
    }
    const [best, n] = (Object.entries(counts) as [FuelGroup, number][]).sort((a, b) => b[1] - a[1])[0];
    const proxy = n > 0 ? GROUP_TO_PROXY[best] : null;
    if (proxy) cache.set(key, proxy);
    return proxy;
  } catch (err) {
    console.warn(`[LANDFIRE] fuel lookup failed at ${key}:`, err);
    return null;
  }
}

/**
 * Rough fallback when LANDFIRE is unavailable. Grass only on the Central Valley floor
 * (west of the Sierra foothills, whose edge runs ~119.4W at 35.5N to ~120.4W at 38N).
 */
export function estimateFuelFromLocation(lat: number, lon: number): Incident["fuelProxy"] {
  if (lat < 35.5) return "chaparral";
  const foothillLon = -119.4 - (lat - 35.5) * 0.4;
  if (lat < 38 && lon > -122.3 && lon < foothillLon) return "grass";
  return "mixed";
}

/** Display label matching the model's fuel classes. */
export function fuelLabel(proxy: Incident["fuelProxy"]): string {
  return { grass: "grass", brush: "shrub", chaparral: "shrub", mixed: "timber" }[proxy];
}

const slopeCache = new TTLCache<number>(24 * 60 * 60 * 1000);

/**
 * Terrain rise/run along the downwind direction, as slope_wind in ml/build_dataset.py
 * (stage_landfire): (elevation 1 km downwind - elevation 1 km upwind) / 2000 m, LANDFIRE LF2020.
 * windFromDeg is the meteorological "from" direction. Null if the service fails or has no data.
 */
export async function fetchSlopeAlongWind(
  lat: number,
  lon: number,
  windFromDeg: number
): Promise<number | null> {
  const down = (((windFromDeg + 180) % 360) + 360) % 360;
  const key = `${lat.toFixed(3)},${lon.toFixed(3)},${Math.round(down)}`;
  const hit = slopeCache.get(key);
  if (hit !== null) return hit;

  const pts = [down, down + 180].map((b) => {
    const [la, lo] = destinationPoint(lat, lon, b % 360, 1);
    return [lo, la];
  });
  try {
    const body = new URLSearchParams({
      geometry: JSON.stringify({ points: pts, spatialReference: { wkid: 4326 } }),
      geometryType: "esriGeometryMultipoint",
      returnFirstValueOnly: "true",
      f: "json",
    });
    const res = await fetch(LF_ELEV_URL, { method: "POST", body, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const js = (await res.json()) as { samples?: { locationId?: number; value?: string }[] };
    const elev: (number | null)[] = [null, null];
    for (const s of js.samples ?? []) {
      const v = Number(s.value);
      if (s.locationId !== undefined && s.locationId < 2 && s.value !== "NoData" && Number.isFinite(v)) {
        elev[s.locationId] = v;
      }
    }
    if (elev[0] === null || elev[1] === null) return null;
    const slope = (elev[0] - elev[1]) / 2000;
    slopeCache.set(key, slope);
    return slope;
  } catch (err) {
    console.warn(`[LANDFIRE] elevation lookup failed at ${key}:`, err);
    return null;
  }
}
