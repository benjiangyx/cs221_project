"""Fire-weather climatology for the app's offline weather fallback -> data/climatology/fire_weather.json.

One row per (fire, day/night) from the 2018-2024 training pairs (>= 2 h; the 2025 holdout is left
untouched): medians of the interval-mean ERA5 features the model was trained on, plus the mean
wind vector. lib/climatology.ts pools nearby fires in the same season when live weather fails, so
the fallback is "typical weather while past California fires burned here", in the model's units.

Usage: ml/.venv/bin/python ml/build_weather_climatology.py
"""

from __future__ import annotations

import json

import numpy as np
import pandas as pd

from common import DATA, ML

OUT = ML.parent / "data" / "climatology" / "fire_weather.json"


def main():
    d = pd.read_parquet(DATA / "pairs.parquet")
    d = d[~d.short_dt].copy()
    rad = np.deg2rad(d.wind_from_deg)
    d["u"], d["v"] = d.wind_ms * np.sin(rad), d.wind_ms * np.cos(rad)  # "from" vector, as in stage_weather
    d["night"] = d.night_t0.astype(bool)

    rows = []
    for (fid, night), g in d.groupby(["fire_id", "night"]):
        rows.append({
            "fire": fid,
            "lat": round(float(g.front_lat.mean()), 4), "lon": round(float(g.front_lon.mean()), 4),
            "month": int(g.t0.median().month), "night": bool(night), "n": int(len(g)),
            "wind": round(float(g.wind_ms.median()), 3), "gust": round(float(g.gust_max_ms.median()), 3),
            "temp": round(float(g.temp_c.median()), 3), "rh": round(float(g.rh_pct.median()), 3),
            "vpd": round(float(g.vpd_kpa.median()), 4),
            "u": round(float(g.u.mean()), 3), "v": round(float(g.v.mean()), 3),
        })
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({
        "source": "ERA5 (Open-Meteo archive) interval means over VIIRS pass pairs, CAL FIRE fires 2018-2024",
        "built_by": "ml/build_weather_climatology.py",
        "units": {"wind": "m/s mean", "gust": "m/s max over interval", "temp": "C", "rh": "%", "vpd": "kPa",
                  "u,v": "mean 'from' wind vector, m/s"},
        "rows": rows,
    }, separators=(",", ":")))
    print(f"{len(rows)} fire/day-night rows from {d.fire_id.nunique()} fires -> {OUT} ({OUT.stat().st_size / 1024:.0f} KB)")


if __name__ == "__main__":
    main()
