import { describe, it, expect, vi, afterEach } from "vitest";
import { climatologyWindow } from "@/lib/climatology";
import { fetchWeather } from "@/lib/openmeteo";
import { modelWeather } from "@/lib/spread-gbdt";

afterEach(() => vi.unstubAllGlobals());

describe("climatologyWindow (shipped data)", () => {
  it("uses nearby fires in fire season", () => {
    // Paradise / Camp Fire area, mid-August afternoon (local)
    const c = climatologyWindow(39.76, -121.6, new Date("2026-08-15T21:00:00Z"))!;
    expect(c.basis.scope).toBe("nearby");
    expect(c.basis.fires).toBeGreaterThanOrEqual(8);
    expect(c.basis.months).toBe("Jul–Aug–Sep");
    expect(c.window.hours).toBe(0);
    expect(c.window.humidityPct).toBeGreaterThan(5);
    expect(c.window.humidityPct).toBeLessThan(80);
  });

  it("widens to statewide when few fires match (winter)", () => {
    const c = climatologyWindow(41.5, -120.5, new Date("2026-02-10T21:00:00Z"))!;
    expect(c.basis.scope).toBe("statewide");
    expect(c.basis.fires).toBeGreaterThanOrEqual(8);
  });

  it("all values finite", () => {
    for (const m of [0, 3, 6, 9]) {
      const c = climatologyWindow(36, -119, new Date(Date.UTC(2026, m, 15, 10)))!;
      for (const v of Object.values(c.window)) if (typeof v === "number") expect(Number.isFinite(v)).toBe(true);
    }
  });
});

describe("fetchWeather fallback", () => {
  it("returns labeled climatology, never fixed values, when Open-Meteo fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("connect timeout")));
    const w = (await fetchWeather(34.6, -117.3, new Date("2026-12-01T03:00:00Z")))!;
    const urls = vi.mocked(fetch).mock.calls.map((c) => String(c[0]));
    expect(urls.filter((u) => u.includes("open-meteo"))).toHaveLength(2); // one retry
    expect(urls.some((u) => u.includes("weather.gov"))).toBe(true); // then NWS, also failing
    expect(w.source).toBe("climatology");
    expect(w.climatology?.fires).toBeGreaterThanOrEqual(8);
    expect(w.windSpeedMps).not.toBe(8.2); // old hard-coded fallback
    expect(modelWeather(w).source).toBe("climatology");
  });

  it("treats a response without current conditions as a failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(JSON.stringify({ current: {} }), { status: 200 })));
    const w = (await fetchWeather(34.6, -117.3))!;
    expect(w.source).toBe("climatology");
  });

  it("uses Open-Meteo when it answers", async () => {
    const body = {
      current: { wind_speed_10m: 3, wind_gusts_10m: 6, wind_direction_10m: 200, temperature_2m: 15, relative_humidity_2m: 60 },
    };
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(JSON.stringify(body), { status: 200 })));
    const w = (await fetchWeather(34.6, -117.3))!;
    expect(w).toMatchObject({ source: "open-meteo", windSpeedMps: 3, window: null });
    expect(modelWeather(w).source).toBe("current");
  });
});
