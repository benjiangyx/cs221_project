"""Do footprint-shape inputs help the growth model? Compares three input sets for the radial-rate model.

  A  original inputs (fire size from the leaky component area)
  B  A with fire size from the t0-only footprint (honest baseline)
  C  B + five shape inputs from build_shape_features.py

Same protocol as the deployed model: fire-grouped CV grid (train.fit), calibrate the circle envelope on the
cal split, evaluate coverage and area vs the constant circle on test and 2025 (fire-bootstrap CIs).
Does not touch models.pkl. Writes results/shape_experiment.json.

Usage: ml/.venv/bin/python ml/experiment_shape.py
"""

from __future__ import annotations

import json
import warnings

import numpy as np
import pandas as pd
from sklearn.inspection import permutation_importance

from build_shape_features import SHAPE_FEATURES
from common import (FEATURES, RATE_EPS, RESULTS, envelope_areas, growth_geometry, load_pairs, normalized_scores,
                    pair_coverage, params_circle, weighted_quantile)
from evaluate import bootstrap_ci
from train import fit

warnings.filterwarnings("ignore")

A_FEATURES = [("log_foot_area" if f == "log_foot_area_t0" else f) for f in FEATURES]  # original, leaky size
B_FEATURES = [("log_foot_area_t0" if f == "log_foot_area" else f) for f in FEATURES]
VARIANTS = {"A_leaky_size": A_FEATURES, "B_leak_free_size": B_FEATURES, "C_plus_shape": B_FEATURES + SHAPE_FEATURES}


def circle(d: pd.DataFrame, rate) -> pd.DataFrame:
    return params_circle(d, 0.0).assign(rate_kmh=np.maximum(np.asarray(rate), 1e-3))


def main():
    d, h = load_pairs(), load_pairs("pairs_2025.parquet")
    assert "log_foot_area_t0" in d and "log_foot_area_t0" in h, "run build_shape_features.py first"
    tr = d[(d.split == "train") & (d.n_new > 0)]
    cal = d[(d.split == "cal") & (d.n_new > 0)]
    sets = {"test": d[(d.split == "test") & (d.n_new > 0)].reset_index(drop=True),
            "holdout_2025": h[h.n_new > 0].reset_index(drop=True)}
    geom_cal = growth_geometry(cal)
    geoms = {k: growth_geometry(v) for k, v in sets.items()}

    # constant-rate circle: the reference every area is compared to
    const = float(tr.rate_kmh.median())
    k_const = weighted_quantile(normalized_scores(cal, circle(cal, np.full(len(cal), const)), geom_cal), 0.9)
    ref = {s: envelope_areas(df, circle(df, np.full(len(df), const)), geoms[s], k_const) for s, df in sets.items()}

    out = {"leak": {"frac_pairs_size_differs": float((~np.isclose(d.log_foot_area, d.log_foot_area_t0)).mean())}}
    y_tr = np.log(tr.circ_rate_kmh + RATE_EPS).to_numpy()
    for name, feats in VARIANTS.items():
        m, info = fit(tr[feats], y_tr, tr.fire_id, name)
        rate = lambda df: np.exp(m.predict(df[feats])) - RATE_EPS  # noqa: E731
        k = {a: weighted_quantile(normalized_scores(cal, circle(cal, rate(cal)), geom_cal), a) for a in (0.5, 0.9)}
        res = {"cv_r2": 1 - info["cv_mse"] / info["var_y"], "k90": k[0.9], "k50": k[0.5]}
        for s, df in sets.items():
            P = circle(df, rate(df))
            sc = normalized_scores(df, P, geoms[s])
            lr = np.log(envelope_areas(df, P, geoms[s], k[0.9]) / ref[s])
            ok = np.isfinite(lr)
            y = np.log(df.circ_rate_kmh + RATE_EPS)
            res[s] = {"r2": float(1 - ((y - m.predict(df[feats])) ** 2).mean() / y.var(ddof=0)),
                      "coverage90": float(pair_coverage(sc, k[0.9]).mean()),
                      "coverage50": float(pair_coverage(sc, k[0.5]).mean()),
                      "area_vs_circle": float(np.exp(lr[ok].mean())),
                      "area_ci95": bootstrap_ci(lr[ok], df.fire_id.to_numpy()[ok])}
        if name == "C_plus_shape":
            te = sets["test"]
            pi = permutation_importance(m, te[feats], np.log(te.circ_rate_kmh + RATE_EPS), n_repeats=20,
                                        random_state=0, scoring="neg_mean_squared_error")
            res["perm_importance_test"] = dict(sorted(zip(feats, map(float, pi.importances_mean)), key=lambda t: -t[1]))
        out[name] = res

    (RESULTS / "shape_experiment.json").write_text(json.dumps(out, indent=2))
    print(f"\nfire-size leak: t0-only size differs in {out['leak']['frac_pairs_size_differs']:.1%} of pairs\n")
    print(f"{'variant':18s} {'CV R2':>6s} | " + " | ".join(f"{s:>12s} R2   cov90 cov50  area vs circle [95% CI]" for s in sets))
    for name in VARIANTS:
        r = out[name]
        cells = [f"{r[s]['r2']:+.3f} {r[s]['coverage90']:.3f} {r[s]['coverage50']:.3f}  "
                 f"{r[s]['area_vs_circle']:.3f} [{r[s]['area_ci95'][0]:.2f}, {r[s]['area_ci95'][1]:.2f}]" for s in sets]
        print(f"{name:18s} {r['cv_r2']:6.3f} | " + " | ".join(f"{c:>55s}" for c in cells))
    print("\nC permutation importance (test, MSE increase):",
          {k: round(v, 4) for k, v in list(out["C_plus_shape"]["perm_importance_test"].items())[:8]})
    print(f"-> {RESULTS / 'shape_experiment.json'}")


if __name__ == "__main__":
    main()
