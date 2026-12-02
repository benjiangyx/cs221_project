"""Leak-free footprint size and shape features per pair -> ml/data/shape_features{_2025}.parquet.

The stored pair geometry can't be used for inputs: `foot_xy` keeps only footprint points near the
*new* (t1) pixels, and components were linked through new pixels, so `foot_area_km2` can include
patches joined only by future growth. Here each pair's footprint is rebuilt from the cached raw
detections with t0 information only: dedup of all passes up to t0, components on the footprint alone.
The app computes the same thing live (lib/prev-growth.ts main component).

Usage:
  ml/.venv/bin/python ml/build_shape_features.py            # 2018-2024 -> shape_features.parquet
  ml/.venv/bin/python ml/build_shape_features.py --holdout  # 2025     -> shape_features_2025.parquet
"""

from __future__ import annotations

import argparse

import numpy as np
import pandas as pd
from scipy.spatial import cKDTree

from build_dataset import (DEDUP_GRID_M, LINK_M, ROOT, assign_detections, components, dedup, split_passes,
                           stage_firms, stage_fires)
from footprint import inside_region, region_area, region_boundary_points

PIECES_RADIUS_M = 10_000  # components with a point this close to the front count as pieces of the fire
EDGE_KM = 0.4  # active detections within this distance of the outline count as "on the edge"
SHAPE_FEATURES = ["log_hull_area", "log_elongation", "wind_align", "n_pieces", "active_edge_frac"]


def shape_of(C_km: np.ndarray, active_km: np.ndarray, downwind_deg: float) -> dict:
    """Shape features of one footprint component (km) given its active t0 detections."""
    out = {"log_hull_area": np.log1p(region_area(C_km)), "log_elongation": 0.0, "wind_align": np.nan}
    if len(C_km) >= 3:
        ev, evec = np.linalg.eigh(np.cov(C_km.T))
        if ev[0] > 1e-12:
            out["log_elongation"] = 0.5 * float(np.log(ev[1] / ev[0]))
        major = evec[:, 1]  # (east, north)
        axis_deg = np.degrees(np.arctan2(major[0], major[1]))
        out["wind_align"] = float(abs(np.cos(np.deg2rad(axis_deg - downwind_deg))))
    if len(active_km):
        edge, tri, keep = region_boundary_points(C_km)
        on_edge = cKDTree(edge).query(active_km)[0] <= EDGE_KM
        out["active_edge_frac"] = float((on_edge | ~inside_region(active_km, tri, keep)).mean())
    else:
        out["active_edge_frac"] = np.nan
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--holdout", action="store_true")
    args = ap.parse_args()
    years = [2025] if args.holdout else list(range(2018, 2025))
    tag = "_2025" if args.holdout else ""
    pairs = pd.read_parquet(ROOT / f"pairs{tag}.parquet",
                            columns=["fire_id", "comp", "t0", "front_x", "front_y", "wind_from_deg", "foot_area_km2"])
    det = assign_detections(stage_fires(years), stage_firms(years))
    det = det[det.fire_id.isin(pairs.fire_id.unique())]

    rows = []
    for fid, g in det.groupby("fire_id"):
        want = pairs[pairs.fire_id == fid]
        passes = split_passes(g)
        for i, p in enumerate(passes):
            t0 = p.t.median()
            here = want[want.t0 == t0]
            if here.empty:
                continue
            foot = dedup(pd.concat(passes[: i + 1])[["x", "y"]].to_numpy())
            lab = components(foot, LINK_M)
            tree = cKDTree(foot)
            act = p[["x", "y"]].to_numpy()
            act_lab = lab[tree.query(act)[1]]
            for r in here.itertuples():
                front = np.array([r.front_x, r.front_y])
                c = lab[tree.query(front)[1]]
                C = foot[lab == c]
                near = np.unique(lab[tree.query_ball_point(front, PIECES_RADIUS_M)])
                feats = shape_of(C / 1000, act[act_lab == c] / 1000, (r.wind_from_deg + 180) % 360)
                rows.append({"fire_id": fid, "comp": r.comp, "t0": t0,
                             "foot_area_t0_km2": len(C) * (DEDUP_GRID_M / 1000) ** 2,
                             "n_pieces": int(len(near)), **feats})
    out = pd.DataFrame(rows)
    path = ROOT / f"shape_features{tag}.parquet"
    out.to_parquet(path)
    m = pairs.merge(out, on=["fire_id", "comp", "t0"], how="left")
    print(f"{len(out)} rows for {len(pairs)} pairs ({m.foot_area_t0_km2.notna().mean():.3f} matched) -> {path}")
    diff = ~np.isclose(m.foot_area_km2, m.foot_area_t0_km2)
    print(f"leak check: foot area differs from the t0-only area in {diff.mean():.3f} of pairs; "
          f"median ratio where it differs {np.nanmedian(m.foot_area_km2[diff] / m.foot_area_t0_km2[diff]):.2f}")
    print(out[["foot_area_t0_km2", *SHAPE_FEATURES]].describe().round(3).to_string())


if __name__ == "__main__":
    main()
