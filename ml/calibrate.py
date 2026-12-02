"""Split-conformal calibration of envelope scale k per method on the calibration split.

k_alpha is the pair-weighted alpha-quantile of normalized scores; constant baselines use the median train rate.
Usage: ml/.venv/bin/python ml/calibrate.py
"""

from __future__ import annotations

import json
import pickle

import numpy as np
import pandas as pd

from sector import load_profile, profile_verts
from common import (RESULTS, growth_geometry, load_pairs, normalized_scores, params_anderson, params_circle,
                    params_gbdt, params_gbdt_circle, params_wind_cone, weighted_quantile)

LEVELS = [0.5, 0.7, 0.8, 0.9, 0.95]


def params_sector(models, d, profile: dict, by_wind: bool) -> pd.DataFrame:
    """Learned radial rate x fixed 8-sector profile (pooled, or by wind tertile), rotated downwind."""
    if by_wind:
        b = np.digitize(d.wind_ms.to_numpy(), profile["wind_edges_ms"])
        rhos = [profile["by_wind"][j] for j in b]
    else:
        rhos = [profile["pooled"]] * len(d)
    verts = [profile_verts(rho, dw) for rho, dw in zip(rhos, d.downwind_deg)]
    P = params_gbdt_circle(models, d)
    return P.assign(verts=pd.Series(verts, index=d.index, dtype=object))


def method_params(d, models, const_rate):
    profile = load_profile()
    sector = {} if profile is None else {
        "gbdt_sector8": params_sector(models, d, profile, by_wind=False),
        "gbdt_sector8_wind": params_sector(models, d, profile, by_wind=True),
    }
    return {
        "gbdt": params_gbdt(models, d),
        "wind_cone_v1": params_wind_cone(d),
        "circle_const": params_circle(d, const_rate),
        "anderson_const": params_anderson(d, const_rate),
        # ablations
        "gbdt_circle": params_gbdt_circle(models, d),
        "gbdt_rate_circle": params_circle(d, 0).assign(rate_kmh=params_gbdt(models, d).rate_kmh),
        "gbdt_rate_anderson_shape": params_anderson(d, 0).assign(rate_kmh=params_gbdt(models, d).rate_kmh),
        **sector,
    }


def main():
    d = load_pairs()
    models = pickle.load(open(RESULTS / "models.pkl", "rb"))["models"]
    tr = d[d.split == "train"]
    const_rate = float(tr[tr.n_new > 0].rate_kmh.median())
    cal = d[(d.split == "cal") & (d.n_new > 0)]
    geom = growth_geometry(cal)
    out = {"const_rate_kmh": const_rate, "n_cal_pairs": int(len(cal)), "n_cal_fires": int(cal.fire_id.nunique()),
           "k": {}}
    for name, P in method_params(cal, models, const_rate).items():
        sc = normalized_scores(cal, P, geom)
        out["k"][name] = {str(a): weighted_quantile(sc, a) for a in LEVELS}
        print(f"  {name:26s} k90={out['k'][name]['0.9']:.3f}")
    (RESULTS / "calibration.json").write_text(json.dumps(out, indent=2))
    print(f"calibrated on {len(cal)} growth pairs from {cal.fire_id.nunique()} fires -> {RESULTS / 'calibration.json'}")


if __name__ == "__main__":
    main()
