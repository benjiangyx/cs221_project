import { describe, it, expect } from "vitest";
import { aggregateWindow, MODEL_WINDOW_H } from "@/lib/openmeteo";
import { buildFeatures, loadGbdtModel, modelWeather, type GbdtModel } from "@/lib/spread-gbdt";
import type { Incident, Weather } from "@/lib/types";

/** 24 hourly rows from 2026-08-01T00:00 (Open-Meteo timezone=GMT returns naive UTC times). */
function hourly(over: Partial<Record<string, (number | null)[]>> = {}) {
  const n = 24;
  const fill = (v: number) => Array.from({ length: n }, () => v);
  return {
    time: Array.from({ length: n }, (_, i) => `2026-08-01T${String(i).padStart(2, "0")}:00`),
    wind_speed_10m: fill(4),
    wind_gusts_10m: fill(8),
    wind_direction_10m: fill(270),
    temperature_2m: fill(30),
    relative_humidity_2m: fill(20),
    vapour_pressure_deficit: fill(3),
    ...over,
  } as Parameters<typeof aggregateWindow>[0];
}

describe("aggregateWindow", () => {
  const now = new Date("2026-08-01T06:20:00Z");

  it("spans floor(now) .. ceil(now + 11.5 h), inclusive", () => {
    const w = aggregateWindow(hourly(), now)!;
    expect(MODEL_WINDOW_H).toBe(11.5);
    expect(w.startISO).toBe("2026-08-01T06:00:00.000Z");
    expect(w.endISO).toBe("2026-08-01T18:00:00.000Z");
    expect(w.hours).toBe(13);
  });

  it("means, max gust, and vector-mean direction", () => {
    const speed = Array.from({ length: 24 }, (_, i) => i); // window hours 6..18 -> mean 12
    const gust = Array.from({ length: 24 }, (_, i) => (i === 10 ? 25 : i === 20 ? 99 : 8)); // 20h is outside
    const dir = Array.from({ length: 24 }, (_, i) => (i % 2 ? 350 : 10)); // straddles north
    const w = aggregateWindow(hourly({ wind_speed_10m: speed, wind_gusts_10m: gust, wind_direction_10m: dir }), now)!;
    expect(w.windSpeedMps).toBeCloseTo(12, 10);
    expect(w.windGustMaxMps).toBe(25);
    const d = w.windFromDeg > 180 ? w.windFromDeg - 360 : w.windFromDeg;
    expect(Math.abs(d)).toBeLessThan(3); // near 0, not the arithmetic mean of 180
    expect(w.windSteadiness).toBeGreaterThan(0.95);
  });

  it("drops hours with any missing value, like dropna()", () => {
    const t = Array.from({ length: 24 }, (_, i) => (i === 7 ? null : 30));
    expect(aggregateWindow(hourly({ temperature_2m: t }), now)!.hours).toBe(12);
  });

  it("null when the forecast does not cover the window", () => {
    expect(aggregateWindow(hourly(), new Date("2026-08-03T00:00:00Z"))).toBeNull();
  });
});

describe("modelWeather", () => {
  const current: Weather = { source: "open-meteo", windSpeedMps: 2, windGustMps: 3, windDirDeg: 90, temperatureC: 20, humidityPct: 50 };

  it("prefers the forecast window", () => {
    const w = aggregateWindow(hourly(), new Date("2026-08-01T06:20:00Z"));
    const mw = modelWeather({ ...current, window: w });
    expect(mw).toMatchObject({ source: "forecast", windMps: 4, gustMaxMps: 8, windFromDeg: 270, vpdKpa: 3 });
  });

  it("falls back to current conditions", () => {
    const mw = modelWeather({ ...current, window: null });
    expect(mw).toMatchObject({ source: "current", windMps: 2, gustMaxMps: 3, windFromDeg: 90 });
    expect(mw.vpdKpa).toBeCloseTo(1.17, 2); // Tetens at 20 C, 50% RH
  });

  it("feeds the window into the feature vector", () => {
    const model = loadGbdtModel() as GbdtModel;
    const incident: Incident = {
      id: "t", name: "T", lat: 38, lon: -121, startTimeISO: "2026-08-01T00:00:00Z",
      perimeter: { type: "Point", radiusMeters: 800 }, fuelProxy: "grass", notes: "",
    };
    const w = aggregateWindow(hourly(), new Date("2026-08-01T06:20:00Z"));
    const { x } = buildFeatures(model, { incident, weather: { ...current, window: w } });
    const f = (n: string) => x[model.features.indexOf(n)];
    expect([f("wind_ms"), f("gust_max_ms"), f("temp_c"), f("rh_pct"), f("vpd_kpa")]).toEqual([4, 8, 30, 20, 3]);
  });
});
