import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { computePrevGrowth, toEpsg3310 } from "@/lib/prev-growth";
import { buildFeatures, loadGbdtModel, type GbdtModel } from "@/lib/spread-gbdt";
import type { FirmsHotspot, Incident, Weather } from "@/lib/types";

const fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures", "prev_growth_parity.json"), "utf8")
) as {
  cases: {
    fire: string;
    expected: number | null;
    incident: { lat: number; lon: number; radiusMeters: number };
    hotspots: FirmsHotspot[];
  }[];
};

describe("toEpsg3310", () => {
  it("matches pyproj EPSG:4326 -> EPSG:3310", () => {
    // pyproj Transformer.from_crs(4326, 3310, always_xy=True)
    const ref: [number, number, number, number][] = [
      [34, -118, 184755.8686, -444218.1757],
      [41.8, -124.2, -349519.4465, 427997.595],
      [32.7, -114.5, 516185.2707, -575274.9653],
    ];
    for (const [lat, lon, x, y] of ref) {
      const [px, py] = toEpsg3310(lat, lon);
      expect(px).toBeCloseTo(x, 3);
      expect(py).toBeCloseTo(y, 3);
    }
  });
});

describe("computePrevGrowth parity with ml/build_dataset.py labels", () => {
  for (const c of fixture.cases) {
    it(`${c.fire} (${c.hotspots.length} detections) -> ${c.expected}`, () => {
      const got = computePrevGrowth(c.hotspots, c.incident).prevRateKmh;
      if (c.expected === null) expect(got).toBeNull();
      else expect(got).toBeCloseTo(c.expected, 6);
    });
  }
});

function hs(lat: number, lon: number, date: string, time: string, satellite: string, confidence = "n"): FirmsHotspot {
  return {
    latitude: lat, longitude: lon, brightness: 330, scan: 0.4, track: 0.4,
    acq_date: date, acq_time: time, satellite, instrument: "VIIRS", confidence,
    version: "2.0NRT", bright_t31: 290, frp: 10, daynight: "D",
  };
}

describe("computePrevGrowth", () => {
  const inc = { lat: 38, lon: -121, radiusMeters: 1000 };

  it("single pass: front but no previous rate", () => {
    const g = computePrevGrowth([hs(38, -121, "2026-08-01", "2030", "N20"), hs(38.001, -121, "2026-08-01", "2031", "N20")], inc);
    expect(g.prevRateKmh).toBeNull();
    expect(g.front?.lat).toBeCloseTo(38.0005, 6);
  });

  it("no new pixels between passes -> 0", () => {
    const g = computePrevGrowth([hs(38, -121, "2026-08-01", "2030", "N20"), hs(38, -121, "2026-08-01", "2120", "N")], inc);
    expect(g.prevRateKmh).toBe(0);
    expect(g.prevDtH).toBeCloseTo(50 / 60, 6);
  });

  it("passes more than 26 h apart -> null", () => {
    const g = computePrevGrowth([hs(38, -121, "2026-08-01", "2030", "N20"), hs(38, -121, "2026-08-03", "0030", "N")], inc);
    expect(g.prevRateKmh).toBeNull();
  });

  it("one new pixel ~1.1 km away over 12 h -> radial distance / dt", () => {
    const g = computePrevGrowth([hs(38, -121, "2026-08-01", "0930", "N"), hs(38.01, -121, "2026-08-01", "2130", "N")], inc);
    expect(g.prevRateKmh).toBeGreaterThan(1.0 / 12);
    expect(g.prevRateKmh).toBeLessThan(1.25 / 12);
  });

  it("ignores NOAA-21, low-confidence detections, and unconnected fires", () => {
    const g = computePrevGrowth([
      hs(38, -121, "2026-08-01", "0930", "N"),
      hs(38.01, -121, "2026-08-01", "2130", "N", "l"), // low confidence: dropped
      hs(38.01, -121, "2026-08-01", "2100", "N21"), // not a training satellite
      hs(38.3, -121, "2026-08-01", "2130", "N"), // separate fire 33 km away
      hs(38, -121, "2026-08-01", "2130", "N"),
    ], inc);
    expect(g.prevRateKmh).toBe(0);
  });
});

describe("buildFeatures with live prev rate and slope", () => {
  const model = loadGbdtModel() as GbdtModel;
  const weather: Weather = { source: "open-meteo", windSpeedMps: 8, windGustMps: 12, windDirDeg: 245, temperatureC: 29, humidityPct: 18 };
  const incident: Incident = {
    id: "t", name: "T", lat: 38, lon: -121, startTimeISO: "2026-08-01T00:00:00Z",
    perimeter: { type: "Point", radiusMeters: 800 }, fuelProxy: "grass", notes: "",
  };

  it("fills log_prev_rate and slope_wind, and drops them from missing", () => {
    const { x, missing } = buildFeatures(model, { incident, weather, prevRateKmh: 0, slopeAlongWind: 0.12 });
    expect(x[model.features.indexOf("log_prev_rate")]).toBeCloseTo(Math.log(model.rate_eps), 12);
    expect(x[model.features.indexOf("slope_wind")]).toBe(0.12);
    expect(missing).not.toContain("log_prev_rate");
    expect(missing).not.toContain("slope_wind");
  });

  it("leaves them missing when unknown", () => {
    const { missing } = buildFeatures(model, { incident, weather });
    expect(missing).toEqual(expect.arrayContaining(["log_prev_rate", "slope_wind"]));
  });
});

describe("computePrevGrowth footprint", () => {
  const inc = { lat: 38, lon: -121, radiusMeters: 1000 };
  const h = (lat: number, lon: number, time: string, sat = "N") => ({
    latitude: lat, longitude: lon, brightness: 330, scan: 0.4, track: 0.4,
    acq_date: "2026-08-01", acq_time: time, satellite: sat, instrument: "VIIRS", confidence: "n",
    version: "2.0NRT", bright_t31: 290, frp: 10, daynight: "D",
  });

  it("returns the main component's deduped footprint; ignores a separate fire", () => {
    const hs = [
      h(38, -121, "0930"), h(38.0001, -121, "0930"), // same 200 m cell: deduped
      h(38.01, -121, "2130"),
      h(38.3, -121, "2130"), // 33 km away: separate fire, not in the footprint
    ];
    const g = computePrevGrowth(hs, inc);
    expect(g.footprintCount).toBe(2);
    expect(g.footprint).toHaveLength(2);
    expect(g.footprint!.every((p) => p.lat < 38.1)).toBe(true);
  });

  it("thins large footprints to <= 800 points but reports the full count", () => {
    const hs = [];
    for (let i = 0; i < 40; i++) for (let j = 0; j < 30; j++) hs.push(h(38 + i * 0.0025, -121 + j * 0.003, "0930"));
    const g = computePrevGrowth(hs, { ...inc, radiusMeters: 20000 });
    expect(g.footprintCount).toBe(1200);
    expect(g.footprint!.length).toBe(800);
  });
});
