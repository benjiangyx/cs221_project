import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import { nwsGridToHourly, type NwsGridProperties } from "@/lib/nws";
import { fetchWeather, nwsWeather } from "@/lib/openmeteo";
import { modelWeather } from "@/lib/spread-gbdt";

const grid = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "nws_grid.json"), "utf8"))
  .properties as NwsGridProperties;
const NOW = new Date("2026-11-30T15:20:00Z");

afterEach(() => vi.unstubAllGlobals());

describe("nwsGridToHourly", () => {
  const h = nwsGridToHourly(grid);

  it("converts km/h to m/s", () => {
    const i = h.time.indexOf("2026-11-30T15:00");
    expect(h.wind_speed_10m[i]).toBeCloseTo(22.224 / 3.6, 10);
    expect(h.wind_gusts_10m[i]).toBeCloseTo(35.188 / 3.6, 10);
  });

  it("fills every hour a multi-hour value covers", () => {
    // windDirection 170 is valid 14:00/PT2H
    expect(h.wind_direction_10m[h.time.indexOf("2026-11-30T14:00")]).toBe(170);
    expect(h.wind_direction_10m[h.time.indexOf("2026-11-30T15:00")]).toBe(170);
    expect(h.wind_direction_10m[h.time.indexOf("2026-11-30T16:00")]).toBe(180);
  });

  it("derives VPD from temperature and RH", () => {
    const i = h.time.indexOf("2026-11-30T14:00");
    const t = h.temperature_2m[i]!, rh = h.relative_humidity_2m[i]!;
    expect(h.vapour_pressure_deficit[i]).toBeCloseTo(0.6108 * Math.exp((17.27 * t) / (t + 237.3)) * (1 - rh / 100), 10);
  });
});

describe("nwsWeather", () => {
  it("this hour for display, 11.5 h window for the model", () => {
    const w = nwsWeather(nwsGridToHourly(grid), NOW);
    expect(w.source).toBe("nws");
    expect(w.windSpeedMps).toBeCloseTo(22.224 / 3.6, 10);
    expect(w.window!.hours).toBeGreaterThanOrEqual(12);
    expect(w.window!.windGustMaxMps).toBeGreaterThanOrEqual(w.windGustMps);
    expect(modelWeather(w).source).toBe("forecast");
  });

  it("throws if the grid does not cover now", () => {
    expect(() => nwsWeather(nwsGridToHourly(grid), new Date("2026-12-05T00:00:00Z"))).toThrow();
  });
});

describe("fetchWeather source order", () => {
  function route(handlers: { openMeteo: boolean; nws: boolean }) {
    return vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes("open-meteo")) {
        if (!handlers.openMeteo) throw new Error("connect timeout");
      }
      if (u.includes("weather.gov")) {
        if (!handlers.nws) throw new Error("NWS down");
        if (u.includes("/points/")) {
          return new Response(JSON.stringify({ properties: { forecastGridData: "https://api.weather.gov/gridpoints/SGX/1,1" } }));
        }
        return new Response(JSON.stringify({ properties: grid }));
      }
      throw new Error(`unexpected ${u}`);
    });
  }

  it("Open-Meteo down -> NWS", async () => {
    vi.stubGlobal("fetch", route({ openMeteo: false, nws: true }));
    const w = (await fetchWeather(34.61, -117.34, NOW))!;
    expect(w.source).toBe("nws");
  });

  it("Open-Meteo and NWS down -> climatology", async () => {
    vi.stubGlobal("fetch", route({ openMeteo: false, nws: false }));
    const w = (await fetchWeather(34.62, -117.35, NOW))!; // new point: avoid NWS point cache
    expect(w.source).toBe("climatology");
  });
});
