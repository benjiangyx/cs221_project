"""Fit the 8-sector spread profile (envelope radius by direction relative to downwind) on the train split.

For each growth pair with >= 5 new pixels, each new pixel's bearing from its nearest footprint point,
relative to downwind, picks one of 8 x 45 deg sectors. rho_j = median over pairs of
(sector-j p90 distance / pair p90 distance). Pooled over all winds, and by wind-speed tertile shrunk toward
the pooled profile. Profiles are normalized to mean 1, so calibration's k carries the scale.
Writes results/sector_profile.json (read by calibrate.py / evaluate.py / export_model.py).

Usage: ml/.venv/bin/python ml/sector.py
"""

from __future__ import annotations

import json

import numpy as np
from scipy.optimize import minimize_scalar
from scipy.spatial import ConvexHull, cKDTree

from common import RESULTS, load_pairs

N_SECTORS = 8
MIN_NEW = 5
SHRINK_N = 50  # pseudo-pairs of the pooled profile mixed into each wind bin
N_VERTS = 32


def pair_sector_ratios(new_xy, foot_xy, downwind_deg) -> np.ndarray:
    """Per-sector p90 growth distance / overall p90 for one pair (NaN for empty sectors)."""
    N, F = np.reshape(new_xy, (-1, 2)), np.reshape(foot_xy, (-1, 2))
    dist, i = cKDTree(F).query(N)
    v = N - F[i]
    rel = (np.degrees(np.arctan2(v[:, 0], v[:, 1])) - downwind_deg) % 360
    sec = ((rel + 180 / N_SECTORS) // (360 / N_SECTORS)).astype(int) % N_SECTORS
    p90 = np.quantile(dist, 0.9)
    return np.array([np.quantile(dist[sec == s], 0.9) / p90 if (sec == s).any() and p90 > 0 else np.nan
                     for s in range(N_SECTORS)])


def normalize(rho: np.ndarray) -> np.ndarray:
    return rho / rho.mean()


def fit_profile(d) -> dict:
    g = d[(d.split == "train") & (d.n_new >= MIN_NEW)]
    R = np.array([pair_sector_ratios(r.new_xy, r.foot_xy, r.downwind_deg) for r in g.itertuples()])
    wind = g.wind_ms.to_numpy()
    pooled = normalize(np.nanmedian(R, axis=0))
    edges = np.quantile(wind, [1 / 3, 2 / 3])
    b = np.digitize(wind, edges)
    bins, counts = [], []
    for j in range(3):
        n = int((b == j).sum())
        raw = normalize(np.nanmedian(R[b == j], axis=0))
        bins.append(normalize((n * raw + SHRINK_N * pooled) / (n + SHRINK_N)).tolist())
        counts.append(n)
    return {"n_sectors": N_SECTORS, "n_pairs": int(len(g)), "pooled": pooled.tolist(),
            "wind_edges_ms": edges.tolist(), "by_wind": bins, "bin_counts": counts, "shrink_n": SHRINK_N}


def profile_verts(rho, downwind_deg: float = 0.0, n: int = N_VERTS) -> np.ndarray:
    """Convex polygon (east, north) through the sector radii, linearly interpolated in angle, rotated so
    sector 0 points downwind."""
    rho = np.asarray(rho, float)
    phi = np.arange(n) * 360.0 / n  # relative to downwind, clockwise
    pos = phi / (360.0 / len(rho))
    j = np.floor(pos).astype(int) % len(rho)
    w = pos - np.floor(pos)
    r = (1 - w) * rho[j] + w * rho[(j + 1) % len(rho)]
    t = np.deg2rad(phi + downwind_deg)
    pts = np.stack([r * np.sin(t), r * np.cos(t)], axis=1)
    return pts[ConvexHull(pts).vertices]  # counter-clockwise


def describe_shape(rho) -> dict:
    """Plain-language shape summary of a profile, plus the rear-focus ellipse L:B closest to it."""
    rho = np.asarray(rho, float)
    head, back = rho[0], rho[4]
    width = (rho[2] + rho[6]) / 2
    phis = np.deg2rad(np.arange(N_SECTORS) * 360 / N_SECTORS)

    def ellipse_r(lb):  # rear-focus polar radius r(phi) = h (1 - e) / (1 - e cos phi), scaled to mean 1
        e = np.sqrt(1 - 1 / lb**2)
        r = (1 - e) / (1 - e * np.cos(phis))
        return r / r.mean()

    res = minimize_scalar(lambda lb: ((ellipse_r(lb) - rho) ** 2).sum(), bounds=(1.0, 8.0), method="bounded")
    return {"head_to_back": float(head / back), "width_to_length": float(2 * width / (head + back)),
            "closest_rear_focus_ellipse_lb": float(res.x),
            "ellipse_fit_rmse": float(np.sqrt(res.fun / N_SECTORS))}


def load_profile() -> dict | None:
    f = RESULTS / "sector_profile.json"
    return json.loads(f.read_text()) if f.exists() else None


def main():
    d = load_pairs()
    prof = fit_profile(d)
    prof["shape"] = describe_shape(prof["pooled"])
    prof["shape_by_wind"] = [describe_shape(b) for b in prof["by_wind"]]
    (RESULTS / "sector_profile.json").write_text(json.dumps(prof, indent=2))
    names = ["down", "down-R", "right", "up-R", "up", "up-L", "left", "down-L"]
    print(f"{prof['n_pairs']} train pairs; wind tertile edges {np.round(prof['wind_edges_ms'], 2)} m/s, n={prof['bin_counts']}")
    print("            " + " ".join(f"{n:>7s}" for n in names))
    print("pooled      " + " ".join(f"{x:7.3f}" for x in prof["pooled"]))
    for k, b in enumerate(prof["by_wind"]):
        print(f"wind bin {k}  " + " ".join(f"{x:7.3f}" for x in b))
    print("shape:", {k: round(v, 3) for k, v in prof["shape"].items()})
    print(f"-> {RESULTS / 'sector_profile.json'}")


if __name__ == "__main__":
    main()
