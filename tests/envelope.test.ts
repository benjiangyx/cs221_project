import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { compileShape, contourField, footprintRegion, profileVerts, regionScore, scoreField } from "@/lib/envelope";
import { distanceKm, pointInPolygon } from "@/lib/geo";

const C = { lat: 37.5, lon: -120.5 };
const KM_LAT = 1 / 111.32;
const kmLon = (lat: number) => KM_LAT / Math.cos((lat * Math.PI) / 180);
const at = (eastKm: number, northKm: number) => ({ lat: C.lat + northKm * KM_LAT, lon: C.lon + eastKm * kmLon(C.lat) });
const inside = (mp: { coordinates: number[][][][] }, p: { lat: number; lon: number }) =>
  mp.coordinates.some((poly) => pointInPolygon(p.lat, p.lon, poly));

describe("compileShape", () => {
  it("ellipse matches ml/ellipse.py elliptical_scores", () => {
    // [dx, dy], bearing, L:B -> Python reference
    const ref: [[number, number], number, number, number][] = [
      [[1, 0], 90, 3, 1.0],
      [[0, 1], 90, 3, 17.485281374238564],
      [[-1, 0], 90, 3, 33.970562748477136],
      [[0.3, -0.7], 200, 2, 2.095758310835823],
      [[2, 2], 45, 1, 2.8284271247461903],
    ];
    for (const [[dx, dy], bearingDeg, lb, want] of ref) {
      expect(compileShape({ kind: "ellipse", lb, bearingDeg })(dx, dy)).toBeCloseTo(want, 9);
    }
  });

  it("polygon gauge: regular 64-gon ~ Euclidean; square is the L-inf norm", () => {
    const n = 64;
    const ngon = Array.from({ length: n }, (_, i) => [Math.sin((2 * Math.PI * i) / n), Math.cos((2 * Math.PI * i) / n)] as [number, number]);
    const g = compileShape({ kind: "polygon", verts: ngon });
    // inscribed n-gon: gauge is within a factor 1/cos(pi/n) of the Euclidean norm
    expect(g(3, 4)).toBeGreaterThanOrEqual(5 - 1e-9);
    expect(g(3, 4)).toBeLessThanOrEqual(5 / Math.cos(Math.PI / n) + 1e-9);
    const sq = compileShape({ kind: "polygon", verts: [[1, 1], [-1, 1], [-1, -1], [1, -1]] });
    expect(sq(0.5, -2)).toBeCloseTo(2, 12);
    expect(sq(0, 0)).toBe(0);
  });

  it("rejects a polygon that doesn't contain the origin", () => {
    expect(() => compileShape({ kind: "polygon", verts: [[1, 1], [2, 1], [2, 2]] })).toThrow();
  });
});

describe("scoreField + contourField", () => {
  it("single point + circle reproduces the disk radius", () => {
    for (const r of [0.3, 1.2, 4]) {
      const ring = contourField(scoreField([C], { kind: "circle" }, r), r).coordinates[0][0];
      for (const [lon, lat] of ring) expect(distanceKm(C.lat, C.lon, lat, lon)).toBeCloseTo(r, 1);
    }
  });

  it("an L-shaped footprint gives a concave envelope", () => {
    // L: a 4 km arm east and a 4 km arm north, points every 200 m
    const fp = [];
    for (let s = 0; s <= 4; s += 0.2) fp.push(at(s, 0), at(0, s));
    const mp = contourField(scoreField(fp, { kind: "circle" }, 0.5), 0.5);
    expect(inside(mp, at(3, 0.3))).toBe(true); // along an arm
    expect(inside(mp, at(3, 3))).toBe(false); // the notch of the L stays outside
  });

  it("50% envelope lies inside the 90% one", () => {
    const fp = [at(0, 0), at(0.2, 0), at(0.4, 0.2), at(-1, 1)];
    const f = scoreField(fp, { kind: "ellipse", lb: 2, bearingDeg: 60 }, 2);
    const small = contourField(f, 0.8), big = contourField(f, 2);
    for (const poly of small.coordinates) {
      for (const [lon, lat] of poly[0]) {
        // pull each small-ring vertex slightly toward the centroid to avoid boundary ties
        const p = { lat: lat + (C.lat - lat) * 0.01, lon: lon + (C.lon - lon) * 0.01 };
        expect(inside(big, p)).toBe(true);
      }
    }
  });

  it("separate fires give separate polygons", () => {
    const mp = contourField(scoreField([at(0, 0), at(10, 0)], { kind: "circle" }, 1), 1);
    expect(mp.coordinates).toHaveLength(2);
  });

  it("800-point footprint stays fast", () => {
    const fp = Array.from({ length: 800 }, (_, i) => at((i % 40) * 0.2, Math.floor(i / 40) * 0.2));
    const t0 = performance.now();
    const f = scoreField(fp, { kind: "circle" }, 3);
    contourField(f, 3);
    expect(f.nx).toBeLessThanOrEqual(301);
    expect(performance.now() - t0).toBeLessThan(5000);
  });
});

describe("profileVerts (ml/sector.py profile_verts)", () => {
  it("matches the Python polygon's gauge", () => {
    // ml/sector.py: profile_verts(by_wind[2], 70.0), ml/ellipse.py: polygon_scores
    const rho = [1.2521058628521067, 1.083223718910389, 0.9745622634690138, 0.797038949040044,
      0.8336691636493236, 0.8754053928996092, 1.018305481442356, 1.1656891677371575];
    const pts = [[1, 0], [0, 1], [-0.5, -0.5], [2, -1], [0.3, 0.9]];
    const want = [0.8525923287503181, 0.925965613730028, 0.872341814755611, 2.0764882221066747, 0.8332344047510504];
    const g = compileShape({ kind: "polygon", verts: profileVerts(rho, 70) });
    pts.forEach(([x, y], i) => expect(g(x, y)).toBeCloseTo(want[i], 10));
  });

  it("points downwind: farther reach toward the downwind bearing", () => {
    const v = profileVerts([1.3, 1.1, 0.9, 0.8, 0.8, 0.8, 0.9, 1.1], 90); // downwind = east
    const g = compileShape({ kind: "polygon", verts: v });
    expect(g(1, 0)).toBeLessThan(g(-1, 0)); // a point 1 km east is "closer" in shape units
  });
});

describe("footprintRegion (concave hull, ml/footprint.py)", () => {
  const fx = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "footprint_region.json"), "utf8")) as {
    foot: [number, number][]; queries: [number, number][]; inside: boolean[]; circle_score: number[];
    region_area_km2: number; n_score_pts: number;
  };
  const region = footprintRegion(fx.foot);
  const triArea = (t: [number, number][]) =>
    Math.abs((t[1][0] - t[0][0]) * (t[2][1] - t[0][1]) - (t[1][1] - t[0][1]) * (t[2][0] - t[0][0])) / 2;

  it("same region area and boundary sampling as Python", () => {
    expect(region.tris.reduce((s, t) => s + triArea(t), 0)).toBeCloseTo(fx.region_area_km2, 6);
    expect(region.scorePts.length).toBe(fx.n_score_pts);
  });

  it("same inside/outside and circle scores on 200 query points", () => {
    const score = compileShape({ kind: "circle" });
    fx.queries.forEach(([x, y], i) => {
      expect(regionScore(region, score, x, y) === 0).toBe(fx.inside[i]);
      expect(regionScore(region, score, x, y)).toBeCloseTo(fx.circle_score[i], 6);
    });
  });

  it("fills sub-pixel gaps but not real gaps", () => {
    // two rows of detections 375 m apart (one VIIRS pixel): filled; 3 km apart: not filled
    const row = (y: number) => Array.from({ length: 10 }, (_, i) => [i * 0.375, y] as [number, number]);
    const score = compileShape({ kind: "circle" });
    expect(regionScore(footprintRegion([...row(0), ...row(0.375)]), score, 1.6, 0.19)).toBe(0);
    expect(regionScore(footprintRegion([...row(0), ...row(3)]), score, 1.6, 1.5)).toBeGreaterThan(1);
  });

  it("alpha 0 is the plain point footprint", () => {
    expect(footprintRegion(fx.foot, 0).tris).toHaveLength(0);
  });
});
