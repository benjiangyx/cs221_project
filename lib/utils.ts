import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

const MPH_PER_MPS = 2.236936;

/** Wind speed for display: m/s (as stored and modelled) to whole mph, matching NWS. */
export function formatMph(mps: number): string {
  return `${Math.round(mps * MPH_PER_MPS)} mph`;
}

const SATELLITE_NAMES: Record<string, string> = { N20: "NOAA-20", N21: "NOAA-21", N: "Suomi NPP" };

/** FIRMS satellite code (e.g. "N20") to its plain name. */
export function satelliteLabel(code: string): string {
  return SATELLITE_NAMES[code] ?? code;
}

/** "1 hotspot" / "3 hotspots" */
export function hotspotCount(n: number): string {
  return `${n} hotspot${n === 1 ? "" : "s"}`;
}
